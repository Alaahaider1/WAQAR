export default function AdminProductsLoading() {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{ padding: "clamp(16px,3vw,32px)", color: "#6B6B63", fontFamily: "'DM Sans',system-ui,sans-serif" }}
    >
      Loading products…
    </div>
  );
}
