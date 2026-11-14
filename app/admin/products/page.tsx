/**
 * Admin Products — Server Component.
 * Fetches from Supabase; no Zustand store.
 */

import Link from "next/link";
import { Suspense } from "react";
import { createServerClient } from "@/src/lib/supabase/server";
import { formatPrice } from "@/lib/utils/formatPrice";
import { Plus, Eye, Pencil } from "lucide-react";
import { updateProductStatusAction } from "@/src/actions/product.actions";
import { DeleteProductButton } from "./DeleteProductButton";
import { ProductsTiming } from "./ProductsTiming";

type ProductRow = {
  id: string;
  slug: string;
  name: string;
  subtitle: string | null;
  base_price: number;
  status: string;
  is_best_seller: boolean;
  is_new: boolean;
  is_featured: boolean;
  categories?: Array<{ id: string; slug: string; name: string }> | { id: string; slug: string; name: string } | null;
  product_images?: Array<{ position: number }>;
};

const S = {
  d: { fontFamily:"'Cormorant Garamond',Georgia,serif" },
  b: { fontFamily:"'DM Sans',system-ui,sans-serif" },
  m: { fontFamily:"'DM Mono',monospace" },
} as const;

const th: React.CSSProperties = {
  ...S.m, fontSize:8, letterSpacing:"0.18em", textTransform:"uppercase",
  color:"#6B6B63", padding:"10px 14px", textAlign:"left",
  backgroundColor:"#F5F0E8", borderBottom:"1px solid #EDE8DC", whiteSpace:"nowrap",
};

export default async function AdminProductsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; category?: string; q?: string }>;
}) {
  const params = await searchParams;

  const FILTERS = [
    { id: "all",       label: "All" },
    { id: "published", label: "Published" },
    { id: "draft",     label: "Draft" },
    { id: "archived",  label: "Archived" },
  ];

  return (
    <div style={{ padding:"clamp(16px,3vw,32px)", display:"flex", flexDirection:"column", gap:20 }}>
      <ProductsTiming />
      {/* Header */}
      <div style={{ display:"flex", alignItems:"flex-start", justifyContent:"space-between", flexWrap:"wrap", gap:12 }}>
        <div>
          <p style={{ ...S.m, fontSize:9, letterSpacing:"0.25em", textTransform:"uppercase", color:"#6B6B63", marginBottom:4 }}>Admin</p>
          <h1 style={{ ...S.d, fontSize:"clamp(22px,4vw,32px)", fontWeight:300, color:"#1A1A18", margin:0 }}>Products</h1>
        </div>
        <Link href="/admin/products/new"
          style={{ display:"inline-flex", alignItems:"center", gap:8, padding:"10px 20px", backgroundColor:"#1A1A18", color:"#FAFAF7", textDecoration:"none", ...S.m, fontSize:10, letterSpacing:"0.15em", textTransform:"uppercase" }}>
          <Plus size={13} strokeWidth={2} /> Add Product
        </Link>
      </div>

      {/* Status filter */}
      <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
        {FILTERS.map(f => {
          const active = (params.status ?? "all") === f.id;
          return (
            <Link key={f.id} href={`/admin/products${f.id !== "all" ? `?status=${f.id}` : ""}`}
              style={{ padding:"7px 14px", border:`1px solid ${active?"#B8965A":"#EDE8DC"}`, backgroundColor:active?"#B8965A":"#FAFAF7", color:active?"#FAFAF7":"#6B6B63", textDecoration:"none", ...S.m, fontSize:8, letterSpacing:"0.12em", textTransform:"uppercase" }}>
              {f.label}
            </Link>
          );
        })}
      </div>

      {/* Table */}
      <Suspense fallback={<ProductsTableLoading />}>
        <ProductsTable status={params.status} category={params.category} />
      </Suspense>
    </div>
  );
}

async function getProducts(status?: string, category?: string) {
  const supabase = await createServerClient();
  let query = supabase
    .from("products")
    .select(`
      id, slug, name, subtitle, base_price,
      status, is_best_seller, is_new, is_featured,
      categories!inner(id, slug, name),
      product_images(position)
    `, { count: "exact" })
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .order("position", { ascending: true, foreignTable: "product_images" })
    .limit(1, { foreignTable: "product_images" })
    .limit(50);

  if (status && status !== "all") {
    query = query.eq("status", status as "published" | "draft" | "archived");
  }
  if (category && category !== "all") {
    query = query.eq("categories.slug", category);
  }

  const startedAt = performance.now();
  const result = await query;
  const queryMs = Math.round(performance.now() - startedAt);
  console.info("[admin-products-timing]", JSON.stringify({ stage: "supabase-query", queryMs, rowCount: result.data?.length ?? 0, status: result.status }));

  if (result.error) {
    console.error("[admin-products] Supabase query failed", { code: result.error.code, message: result.error.message, status: result.status });
    throw new Error(`Could not load products: ${result.error.message}`);
  }
  return { rows: (result.data ?? []) as unknown as ProductRow[], count: result.count ?? result.data?.length ?? 0 };
}

async function ProductsTable({ status, category }: { status?: string; category?: string }) {
  const { rows, count } = await getProducts(status, category);
  const renderStartedAt = performance.now();
  const markup = (
      <>
      <div style={{ ...S.m, fontSize:9, letterSpacing:"0.1em", color:"#6B6B63", textAlign:"right" }} aria-live="polite">{count} products</div>
      <div style={{ backgroundColor:"#FAFAF7", border:"1px solid #EDE8DC", overflowX:"auto" }}>
        <table style={{ width:"100%", borderCollapse:"collapse", minWidth:700 }}>
          <thead>
            <tr>
              <th style={th}>Image</th>
              <th style={th}>Name</th>
              <th style={th}>Category</th>
              <th style={th}>Price</th>
              <th style={th}>Status</th>
              <th style={th}>Badges</th>
              <th style={{ ...th, textAlign:"right" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr><td colSpan={7} style={{ textAlign:"center", padding:"48px 24px" }}>
                <p style={{ ...S.d, fontSize:22, fontWeight:300, color:"#EDE8DC" }}>No products found</p>
              </td></tr>
            ) : rows.map((p: ProductRow, i: number) => {
              const cat = Array.isArray(p.categories) ? p.categories[0] : p.categories;
              const hasImage = (p.product_images ?? []).length > 0;
              const status = p.status as string;
              return (
                <tr key={p.id} style={{ borderBottom: i < rows.length - 1 ? "1px solid #EDE8DC" : "none" }}>
                  <td style={{ padding:"10px 14px", width:56 }}>
                    <div style={{ width:44 }}>
                      {hasImage && <img src={`/api/admin/products/${encodeURIComponent(p.id)}/image`} alt={p.name} loading="lazy" decoding="async" style={{ display:"block", width:"100%", height:"auto" }} />}
                    </div>
                  </td>
                  <td style={{ padding:"10px 14px", maxWidth:180 }}>
                    <p style={{ ...S.b, fontSize:13, fontWeight:500, color:"#1A1A18", margin:"0 0 2px", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{p.name}</p>
                    <p style={{ ...S.m, fontSize:9, color:"#6B6B63", margin:0 }}>{p.subtitle}</p>
                  </td>
                  <td style={{ padding:"10px 14px" }}>
                    <span style={{ ...S.m, fontSize:9, letterSpacing:"0.1em", textTransform:"uppercase" as const, color:"#6B6B63" }}>
                      {cat?.name ?? "—"}
                    </span>
                  </td>
                  <td style={{ padding:"10px 14px" }}>
                    <p style={{ ...S.m, fontSize:13, color:"#1A1A18", margin:0 }}>{formatPrice(Number(p.base_price))}</p>
                  </td>
                  <td style={{ padding:"10px 14px" }}>
                    <form action={async () => { "use server"; await updateProductStatusAction(p.id, status === "published" ? "draft" : "published"); }}>
                      <button type="submit" style={{ ...S.m, fontSize:8, letterSpacing:"0.12em", textTransform:"uppercase" as const, color:status==="published"?"#B8965A":"#6B6B63", backgroundColor:status==="published"?"rgba(184,150,90,0.1)":"#F5F0E8", padding:"3px 8px", border:`1px solid ${status==="published"?"rgba(184,150,90,0.2)":"#EDE8DC"}`, cursor:"pointer" }}>
                        {status}
                      </button>
                    </form>
                  </td>
                  <td style={{ padding:"10px 14px" }}>
                    <div style={{ display:"flex", gap:4, flexWrap:"wrap" }}>
                      {p.is_best_seller && <span style={{ ...S.m, fontSize:7, letterSpacing:"0.08em", textTransform:"uppercase" as const, backgroundColor:"#B8965A", color:"#FAFAF7", padding:"2px 5px" }}>Best</span>}
                      {p.is_new && <span style={{ ...S.m, fontSize:7, letterSpacing:"0.08em", textTransform:"uppercase" as const, backgroundColor:"#1A1A18", color:"#FAFAF7", padding:"2px 5px" }}>New</span>}
                      {p.is_featured && <span style={{ ...S.m, fontSize:7, letterSpacing:"0.08em", textTransform:"uppercase" as const, backgroundColor:"#6B6B63", color:"#FAFAF7", padding:"2px 5px" }}>Feat.</span>}
                    </div>
                  </td>
                  <td style={{ padding:"10px 14px" }}>
                    <div style={{ display:"flex", alignItems:"center", gap:5, justifyContent:"flex-end" }}>
                      <Link href={`/products/${p.slug}`} target="_blank"
                        style={{ width:28, height:28, display:"flex", alignItems:"center", justifyContent:"center", border:"1px solid #EDE8DC", backgroundColor:"#F5F0E8", color:"#6B6B63", textDecoration:"none" }}>
                        <Eye size={12} strokeWidth={1.5} />
                      </Link>
                      <Link href={`/admin/products/${p.id}/edit`}
                        style={{ width:28, height:28, display:"flex", alignItems:"center", justifyContent:"center", border:"1px solid #EDE8DC", backgroundColor:"#F5F0E8", color:"#6B6B63", textDecoration:"none" }}>
                        <Pencil size={12} strokeWidth={1.5} />
                      </Link>
                      <DeleteProductButton productId={p.id} productName={p.name} />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      </>
  );
  console.info("[admin-products-timing]", JSON.stringify({ stage: "server-render-preparation", preparationMs: Math.round(performance.now() - renderStartedAt), rowCount: rows.length }));
  return markup;
}

function ProductsTableLoading() {
  return <div role="status" aria-live="polite" style={{ minHeight: 280, display: "grid", placeItems: "center", border: "1px solid #EDE8DC", background: "#FAFAF7", color: "#6B6B63", fontFamily: "'DM Sans',system-ui,sans-serif" }}>Loading products…</div>;
}
