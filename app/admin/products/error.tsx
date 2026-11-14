"use client";

export default function AdminProductsError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" style={{ padding: "clamp(16px,3vw,32px)", fontFamily: "'DM Sans',system-ui,sans-serif" }}>
      <p style={{ color: "#9B3434", margin: "0 0 12px" }}>
        Products could not be loaded. {error.message || "Check your connection and try again."}
      </p>
      <button
        type="button"
        onClick={reset}
        style={{ padding: "9px 14px", border: "1px solid #B8965A", background: "#B8965A", color: "#FAFAF7", cursor: "pointer" }}
      >
        Retry
      </button>
    </div>
  );
}
