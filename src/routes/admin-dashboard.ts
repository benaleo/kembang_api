import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { Bindings, Variables } from '../types';

const adminDashboard = new OpenAPIHono<{ Bindings: Bindings; Variables: Variables }>();

// PostgREST caps a single select at 1000 rows — page through until exhausted
// so aggregations stay correct no matter how many transactions exist.
const PAGE_SIZE = 1000;
async function fetchAllRows<T>(buildQuery: () => any): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await buildQuery().range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return rows;
}

type IncomeRow = { date: string | null; cost_order: number | null; billed_at: string | null };
type DeliveryRow = { date: string | null; total: number | null; driver_name: string | null };

adminDashboard.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Admin Dashboard'],
    request: {
      query: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }),
    },
    responses: {
      200: {
        description: 'Dashboard aggregates',
        content: {
          'application/json': {
            schema: z.object({
              income: z.array(z.object({ date: z.string(), total: z.number(), dibayar: z.number() })),
              driver_monthly: z.array(
                z.object({
                  month: z.string(),
                  drivers: z.array(z.object({ driver_name: z.string(), total: z.number() })),
                }),
              ),
              driver_today: z.array(z.object({ driver_name: z.string(), total: z.number() })),
            }),
          },
        },
      },
      500: {
        description: 'Server error',
        content: { 'application/json': { schema: z.object({ error: z.string() }) } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase') as any;

    try {
      // Range: first day of the month before the selected month → last day of the
      // selected month (UTC). The selected month defaults to the current one.
      const now = new Date();
      const selected = c.req.valid('query').month;
      const [selYear, selMonth] = selected
        ? selected.split('-').map(Number)
        : [now.getUTCFullYear(), now.getUTCMonth() + 1];
      const fromDate = new Date(Date.UTC(selYear, selMonth - 2, 1));
      const toDate = new Date(Date.UTC(selYear, selMonth, 0, 23, 59, 59, 999));
      const today = now.toISOString().split('T')[0];

      const [incomeRows, deliveryRows, todayRows] = await Promise.all([
        fetchAllRows<IncomeRow>(() =>
          supabase
            .from('transactions')
            .select('date, cost_order, billed_at')
            .gte('date', fromDate.toISOString())
            .lte('date', toDate.toISOString())
            .order('id', { ascending: true }),
        ),
        fetchAllRows<DeliveryRow>(() =>
          supabase
            .from('transaction_deliveries')
            .select('date, total, driver_name')
            .gte('date', fromDate.toISOString())
            .lte('date', toDate.toISOString())
            .order('id', { ascending: true }),
        ),
        fetchAllRows<DeliveryRow>(() =>
          supabase
            .from('transaction_deliveries')
            .select('date, total, driver_name')
            .eq('date', today)
            .order('id', { ascending: true }),
        ),
      ]);

      // --- Income: aggregate per day, then fill every day in range ---
      const dailyData = new Map<string, { total: number; dibayar: number }>();
      for (const t of incomeRows) {
        if (!t.date) continue;
        const dateString = t.date.split('T')[0];
        const entry = dailyData.get(dateString) ?? { total: 0, dibayar: 0 };
        entry.total += t.cost_order || 0;
        if (t.billed_at) entry.dibayar += t.cost_order || 0;
        dailyData.set(dateString, entry);
      }

      const income: { date: string; total: number; dibayar: number }[] = [];
      for (const d = new Date(fromDate); d <= toDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const dateString = d.toISOString().split('T')[0];
        const dayData = dailyData.get(dateString) ?? { total: 0, dibayar: 0 };
        income.push({ date: dateString, total: dayData.total, dibayar: dayData.dibayar });
      }

      // --- Driver: aggregate per month (YYYY-MM) per driver ---
      const monthlyData = new Map<string, Map<string, number>>();
      for (const t of deliveryRows) {
        if (!t.date || !t.driver_name) continue;
        const monthKey = t.date.split('T')[0].slice(0, 7);
        const driverData = monthlyData.get(monthKey) ?? new Map<string, number>();
        driverData.set(t.driver_name, (driverData.get(t.driver_name) || 0) + (t.total || 0));
        monthlyData.set(monthKey, driverData);
      }

      const driver_monthly = [...monthlyData.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, drivers]) => ({
          month,
          drivers: [...drivers.entries()].map(([driver_name, total]) => ({ driver_name, total })),
        }));

      // --- Driver today: aggregate per driver ---
      const todayTotals = new Map<string, number>();
      for (const t of todayRows) {
        if (!t.driver_name) continue;
        todayTotals.set(t.driver_name, (todayTotals.get(t.driver_name) || 0) + (t.total || 0));
      }
      const driver_today = [...todayTotals.entries()].map(([driver_name, total]) => ({
        driver_name,
        total,
      }));

      return c.json({ income, driver_monthly, driver_today }, 200);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal server error';
      return c.json({ error: message }, 500);
    }
  },
);

type TopProductRow = {
  qty: number | null;
  products: { id: number; code: string | null; name: string } | null;
};

// Top 10 best-selling products for one calendar month (1st - last day).
// Only approved, non-template transactions count; free (bonus) items are excluded.
adminDashboard.openapi(
  createRoute({
    method: 'get',
    path: '/top-products',
    tags: ['Admin Dashboard'],
    request: {
      query: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }),
    },
    responses: {
      200: {
        description: 'Top selling products of a month',
        content: {
          'application/json': {
            schema: z.object({
              month: z.string(),
              data: z.array(
                z.object({
                  product_id: z.number(),
                  code: z.string().nullable(),
                  name: z.string(),
                  qty: z.number(),
                }),
              ),
            }),
          },
        },
      },
      500: {
        description: 'Server error',
        content: { 'application/json': { schema: z.object({ error: z.string() }) } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase') as any;

    try {
      const now = new Date();
      const month =
        c.req.valid('query').month ??
        `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const [year, mon] = month.split('-').map(Number);
      const start = `${month}-01`;
      const end = `${month}-${String(new Date(year, mon, 0).getDate()).padStart(2, '0')}`;

      const rows = await fetchAllRows<TopProductRow>(() =>
        supabase
          .from('transaction_products')
          .select('qty, products(id, code, name), transactions!inner(date, status, template_id)')
          .eq('is_free', false)
          .eq('transactions.status', 'approved')
          .is('transactions.template_id', null)
          .gte('transactions.date', start)
          .lte('transactions.date', end)
          .order('id', { ascending: true }),
      );

      const totals = new Map<number, { code: string | null; name: string; qty: number }>();
      for (const row of rows) {
        const product = Array.isArray(row.products) ? row.products[0] : row.products;
        if (!product) continue;
        const current = totals.get(product.id) ?? { code: product.code, name: product.name, qty: 0 };
        current.qty += Number(row.qty) || 0;
        totals.set(product.id, current);
      }

      const data = [...totals.entries()]
        .map(([product_id, v]) => ({ product_id, ...v }))
        .sort((a, b) => b.qty - a.qty)
        .slice(0, 10);

      return c.json({ month, data }, 200);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal server error';
      return c.json({ error: message }, 500);
    }
  },
);

export default adminDashboard;
