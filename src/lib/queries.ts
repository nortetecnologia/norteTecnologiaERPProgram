import { unstable_cache } from "next/cache";
import { createAdminClient } from "./supabase/admin";
import { shouldUseLocalData, readOfflineData } from "./offline";

const TTL = 300;

function buildLast7Days(todayISO: string): string[] {
  const today = new Date(todayISO);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(today);
    d.setDate(d.getDate() - (6 - i));
    return d.toISOString().split("T")[0];
  });
}

function firstOfMonth(todayISO: string): string {
  const d = new Date(todayISO);
  return new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
}

export const getCachedDashboard = (todayISO: string) => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const sales = ((d["erp_pdv_sales"] ?? []) as any[]).filter((s: any) => s.type === "sale");
    const os = (d["erp_service_orders"] ?? []) as any[];
    const products = (d["products"] ?? []) as any[];
    const todaySales = sales.filter((s: any) => s.created_at >= todayISO);
    const openOS = os.filter((o: any) => ["awaiting", "in_progress"].includes(o.status));
    const overdueOS = openOS.filter((o: any) => o.estimated_at && o.estimated_at < todayISO);
    const lowStock = products.filter((p: any) => p.is_active && p.product_type === "product" && p.stock < 5);
    const recentSales = [...sales].sort((a, b) => b.created_at?.localeCompare(a.created_at)).slice(0, 5);
    const days7 = buildLast7Days(todayISO);
    const monthStart = firstOfMonth(todayISO);
    const dailyRevenue = days7.map((date) => ({
      date,
      pdv: sales.filter((s) => s.created_at?.startsWith(date)).reduce((sum: number, s: any) => sum + (s.total ?? 0), 0),
      osCount: os.filter((o) => o.created_at?.startsWith(date)).length,
    }));
    const monthlyPDVTotal = sales.filter((s: any) => s.created_at >= monthStart).reduce((sum: number, s: any) => sum + (s.total ?? 0), 0);
    const osItems = (d["erp_service_order_items"] ?? []) as any[];
    const osMonth = os.filter((o: any) => o.created_at >= monthStart && o.status !== "cancelled");
    const monthlyOSTotal = osMonth.reduce((sum: number, o: any) => {
      const items = osItems.filter((i: any) => i.service_order_id === o.id);
      const itemsTotal = items.reduce((s: number, i: any) => s + (i.quantity ?? 0) * (i.unit_price ?? 0), 0);
      return sum + (o.labor_cost ?? 0) + itemsTotal - (o.discount ?? 0);
    }, 0);
    return Promise.resolve({
      salesRes: { data: todaySales, error: null, count: todaySales.length },
      osRes: { data: openOS, error: null, count: openOS.length },
      overdueOSRes: { data: overdueOS, error: null, count: overdueOS.length },
      stockRes: { data: lowStock, error: null, count: lowStock.length },
      recentSalesRes: { data: recentSales, error: null },
      dailyRevenueRes: dailyRevenue,
      monthlyPDVTotal,
      monthlyOSTotal,
    });
  }
  return unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const days7 = buildLast7Days(todayISO);
      const startISO = days7[0] + "T00:00:00.000Z";
      const [salesRes, osRes, overdueOSRes, stockRes, recentSalesRes, pdvDailyRes, osDailyRes] = await Promise.all([
        supabase.from("erp_pdv_sales").select("total").eq("type", "sale").gte("created_at", todayISO),
        supabase.from("erp_service_orders").select("id", { count: "exact" }).in("status", ["awaiting", "in_progress"]),
        supabase.from("erp_service_orders").select("id", { count: "exact" }).in("status", ["awaiting", "in_progress"]).not("estimated_at", "is", null).lt("estimated_at", todayISO),
        supabase.from("products").select("id", { count: "exact" }).lt("stock", 5).eq("is_active", true).eq("product_type", "product"),
        supabase.from("erp_pdv_sales").select("id, sale_number, total, created_at").eq("type", "sale").order("created_at", { ascending: false }).limit(5),
        supabase.from("erp_pdv_sales").select("created_at, total").eq("type", "sale").gte("created_at", startISO),
        supabase.from("erp_service_orders").select("created_at").gte("created_at", startISO),
      ]);
      const monthStart = firstOfMonth(todayISO);
      const [monthlyRes, monthlyOSRes] = await Promise.all([
        supabase.from("erp_pdv_sales").select("total").eq("type", "sale").gte("created_at", monthStart),
        supabase.from("erp_service_orders").select("labor_cost, discount, erp_service_order_items(quantity, unit_price)").gte("created_at", monthStart).neq("status", "cancelled"),
      ]);
      const dailyRevenueRes = days7.map((date) => ({
        date,
        pdv: (pdvDailyRes.data ?? []).filter((s) => s.created_at?.startsWith(date)).reduce((sum, s) => sum + (s.total ?? 0), 0),
        osCount: (osDailyRes.data ?? []).filter((o) => o.created_at?.startsWith(date)).length,
      }));
      const monthlyPDVTotal = (monthlyRes.data ?? []).reduce((sum, s) => sum + (s.total ?? 0), 0);
      const monthlyOSTotal = (monthlyOSRes.data ?? []).reduce((sum: number, o: any) => {
        const itemsTotal = (o.erp_service_order_items ?? []).reduce(
          (s: number, i: any) => s + (i.quantity ?? 0) * (i.unit_price ?? 0), 0
        );
        return sum + (o.labor_cost ?? 0) + itemsTotal - (o.discount ?? 0);
      }, 0);
      return { salesRes, osRes, overdueOSRes, stockRes, recentSalesRes, dailyRevenueRes, monthlyPDVTotal, monthlyOSTotal };
    },
    ["dashboard", todayISO],
    { revalidate: TTL, tags: ["dashboard", "sales", "service-orders", "products"] }
  )();
};

export const getCachedCustomers = () => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const rows = (d["erp_customers"] ?? []) as any[];
    return Promise.resolve(rows.sort((a, b) => a.name?.localeCompare(b.name)));
  }
  return unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const { data } = await supabase.from("erp_customers").select("*").order("name");
      return data ?? [];
    },
    ["customers-list"],
    { revalidate: TTL, tags: ["customers"] }
  )();
};

export const getCachedProducts = () => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const imgs = (d["product_images"] ?? []) as any[];
    const rows = (d["products"] ?? []) as any[];
    return Promise.resolve(
      rows.sort((a, b) => a.name?.localeCompare(b.name)).slice(0, 200).map((p: any) => ({
        ...p,
        product_images: imgs.filter((i) => i.product_id === p.id),
      }))
    );
  }
  return unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const { data } = await supabase
        .from("products")
        .select("id, name, sku, price, stock, is_active, product_images(url, is_primary)")
        .order("name")
        .limit(200);
      return data ?? [];
    },
    ["products-list"],
    { revalidate: TTL, tags: ["products"] }
  )();
};

export const getCachedServiceOrders = (status?: string) => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const customers = (d["erp_customers"] ?? []) as any[];
    let rows = (d["erp_service_orders"] ?? []) as any[];
    if (status) rows = rows.filter((o: any) => o.status === status);
    return Promise.resolve(
      rows.sort((a, b) => b.created_at?.localeCompare(a.created_at)).slice(0, 100).map((o: any) => ({
        ...o,
        erp_customers: customers.find((c) => c.id === o.customer_id) ?? null,
      }))
    );
  }
  return unstable_cache(
    async () => {
      const supabase = createAdminClient();
      let query = supabase
        .from("erp_service_orders")
        .select("*, erp_customers(name, phone)")
        .order("created_at", { ascending: false })
        .limit(100);
      if (status) query = query.eq("status", status);
      const { data } = await query;
      return data ?? [];
    },
    ["service-orders-list", status ?? "all"],
    { revalidate: 30, tags: ["service-orders", "customers"] }
  )();
};

export const getSaleReceipt = async (id: string) => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const sale = ((d["erp_pdv_sales"] ?? []) as any[]).find((s) => s.id === id);
    if (!sale) return null;
    const customer = ((d["erp_customers"] ?? []) as any[]).find((c) => c.id === sale.customer_id) ?? null;
    return {
      ...sale,
      erp_customers: customer ? { name: customer.name, phone: customer.phone } : null,
      erp_pdv_sale_items: ((d["erp_pdv_sale_items"] ?? []) as any[]).filter((i) => i.sale_id === id),
      erp_pdv_sale_payments: ((d["erp_pdv_sale_payments"] ?? []) as any[]).filter((p) => p.sale_id === id),
    };
  }
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("erp_pdv_sales")
    .select("*, erp_customers(name, phone), erp_pdv_sale_items(*), erp_pdv_sale_payments(*)")
    .eq("id", id)
    .single();
  return data;
};

export const getServiceOrderDetail = async (id: string) => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const os = ((d["erp_service_orders"] ?? []) as any[]).find((o) => o.id === id);
    if (!os) return null;
    const customer = ((d["erp_customers"] ?? []) as any[]).find((c) => c.id === os.customer_id) ?? null;
    const products = (d["products"] ?? []) as any[];
    const items = ((d["erp_service_order_items"] ?? []) as any[])
      .filter((i) => i.service_order_id === id)
      .map((i) => {
        const prod = products.find((p) => p.id === i.product_id);
        return { ...i, products: prod ? { name: prod.name, sku: prod.sku } : null };
      });
    return { ...os, erp_customers: customer, erp_service_order_items: items };
  }
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("erp_service_orders")
    .select("*, erp_customers(*), erp_service_order_items(*, products(name, sku))")
    .eq("id", id)
    .single();
  return data;
};

export const getCachedStock = () => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const products = (d["products"] ?? []) as any[];
    const imgs = (d["product_images"] ?? []) as any[];
    const movements = (d["erp_stock_movements"] ?? []) as any[];
    const activeProducts = products.filter((p: any) => p.is_active && p.product_type === "product");
    const imgProductIds = new Set(imgs.map((i: any) => i.product_id));
    return Promise.resolve({
      allProductsRes: { data: activeProducts.slice(0, 500), error: null },
      lowStockRes: { data: activeProducts.filter((p: any) => p.stock < 5).sort((a: any, b: any) => a.stock - b.stock).slice(0, 50), error: null },
      noImageRes: { data: products.filter((p: any) => p.product_type === "product" && !imgProductIds.has(p.id)).slice(0, 50), error: null },
      noSkuRes: { data: products.filter((p: any) => p.product_type === "product" && !p.sku).slice(0, 50), error: null },
      recentMovRes: {
        data: movements.sort((a: any, b: any) => b.created_at?.localeCompare(a.created_at)).slice(0, 10).map((m: any) => {
          const prod = products.find((p: any) => p.id === m.product_id);
          return { ...m, products: prod ? { id: prod.id, name: prod.name, sku: prod.sku } : null };
        }),
        error: null,
      },
    });
  }
  return unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const [allProductsRes, lowStockRes, noImageRaw, noSkuRes, recentMovRes] = await Promise.all([
        supabase.from("products").select("id, name, sku, barcode, stock, price").eq("is_active", true).eq("product_type", "product").order("name").limit(500),
        supabase.from("products").select("id, name, sku, stock, price, categories(name)").eq("is_active", true).eq("product_type", "product").lt("stock", 5).order("stock").limit(50),
        supabase.from("products").select("id, name, sku, stock, is_active, product_images(id)").eq("product_type", "product").limit(200),
        supabase.from("products").select("id, name, stock, is_active").eq("product_type", "product").is("sku", null).limit(50),
        supabase.from("erp_stock_movements").select("id, type, quantity, reason, created_at, products(id, name, sku)").order("created_at", { ascending: false }).limit(10),
      ]);
      const noImageRes = {
        data: (noImageRaw.data ?? []).filter((p: any) => !p.product_images?.length),
        error: noImageRaw.error,
      };
      return { allProductsRes, lowStockRes, noImageRes, noSkuRes, recentMovRes };
    },
    ["stock-data"],
    { revalidate: TTL, tags: ["products", "stock-movements"] }
  )();
};

// ── PDV ───────────────────────────────────────────────────────────────────────

export const getCachedPDVProducts = () => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const imgs = (d["product_images"] ?? []) as any[];
    const rows = (d["products"] ?? []) as any[];
    return Promise.resolve(
      rows
        .filter((p: any) => p.is_active)
        .sort((a: any, b: any) => a.name?.localeCompare(b.name))
        .map((p: any) => ({
          id: p.id,
          name: p.name,
          price: p.price,
          sku: p.sku,
          barcode: p.barcode,
          stock: p.stock,
          product_images: imgs.filter((i) => i.product_id === p.id),
        }))
    );
  }
  return unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const { data } = await supabase
        .from("products")
        .select("id, name, price, sku, barcode, stock, product_images(url, is_primary)")
        .eq("is_active", true)
        .order("name");
      return data ?? [];
    },
    ["pdv-products"],
    { revalidate: TTL, tags: ["products"] }
  )();
};

export const getCachedPaymentMethods = () => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const rows = (d["payment_methods"] ?? []) as any[];
    return Promise.resolve(
      rows
        .filter((m: any) => m.is_active)
        .sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
        .map((m: any) => ({ name: m.name, label: m.label }))
    );
  }
  return unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const { data } = await supabase
        .from("payment_methods")
        .select("name, label")
        .eq("is_active", true)
        .order("position");
      return data ?? [];
    },
    ["payment-methods"],
    { revalidate: 600, tags: ["payment-methods"] }
  )();
};

export const getCachedActiveEmployees = () => {
  if (shouldUseLocalData()) {
    const d = readOfflineData();
    const rows = (d["erp_employees"] ?? []) as any[];
    return Promise.resolve(
      rows
        .filter((e: any) => e.is_active)
        .sort((a: any, b: any) => a.name?.localeCompare(b.name))
        .map((e: any) => ({ id: e.id, name: e.name }))
    );
  }
  return unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const { data } = await supabase
        .from("erp_employees")
        .select("id, name")
        .eq("is_active", true)
        .order("name");
      return data ?? [];
    },
    ["active-employees"],
    { revalidate: TTL, tags: ["employees"] }
  )();
};

// ── Funcionários ──────────────────────────────────────────────────────────────

export const getCachedEmployeesWithRoles = () =>
  unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const [{ data: employees }, { data: roles }] = await Promise.all([
        supabase
          .from("erp_employees")
          .select("id, name, phone, email, notes, is_active, erp_employee_roles(role_id, erp_roles(id, name, description, is_active))")
          .order("name"),
        supabase
          .from("erp_roles")
          .select("id, name, description, is_active")
          .order("name"),
      ]);
      return { employees: employees ?? [], roles: roles ?? [] };
    },
    ["employees-with-roles"],
    { revalidate: TTL, tags: ["employees"] }
  )();

// ── Produtos (tela de gestão) ─────────────────────────────────────────────────

export const getCachedProductsWithDetails = () =>
  unstable_cache(
    async () => {
      const supabase = createAdminClient();
      const [{ data: products }, { data: categories }] = await Promise.all([
        supabase
          .from("products")
          .select("id, name, description, brand, sku, barcode, internal_code, price, price_max, stock, category_id, subcategory_id, is_active, product_type, product_images(url, is_primary), categories(name), subcategories(name)")
          .order("name")
          .limit(500),
        supabase
          .from("categories")
          .select("id, name, subcategories(id, name)")
          .order("name"),
      ]);
      return { products: products ?? [], categories: categories ?? [] };
    },
    ["products-with-details"],
    { revalidate: TTL, tags: ["products"] }
  )();
