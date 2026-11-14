"use client";

import { useEffect } from "react";

export function ProductsTiming() {
  useEffect(() => {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (navigation) {
      console.info("[admin-products-timing]", {
        stage: "browser-document",
        responseMs: Math.round(navigation.responseEnd - navigation.startTime),
        domContentLoadedMs: Math.round(navigation.domContentLoadedEventEnd - navigation.startTime),
        loadEventMs: Math.round(navigation.loadEventEnd - navigation.startTime),
      });
    }

    const reportProductRequest = (entries: PerformanceEntry[]) => {
      for (const entry of entries) {
        if (entry.entryType !== "resource") continue;
        try {
          if (new URL(entry.name).pathname !== "/admin/products") continue;
          const resource = entry as PerformanceResourceTiming;
          console.info("[admin-products-timing]", {
            stage: "browser-route-request",
            durationMs: Math.round(resource.duration),
            transferSize: resource.transferSize,
          });
        } catch {
          // Ignore non-URL performance entries.
        }
      }
    };

    const existingRequests = performance.getEntriesByType("resource");
    const lastProductRequest = existingRequests.filter((entry) => {
      try {
        return new URL(entry.name).pathname === "/admin/products";
      } catch {
        return false;
      }
    }).at(-1);
    if (lastProductRequest) reportProductRequest([lastProductRequest]);

    const observer = new PerformanceObserver((list) => reportProductRequest(list.getEntries()));
    observer.observe({ type: "resource" });
    const stopObserving = window.setTimeout(() => observer.disconnect(), 30_000);
    return () => {
      window.clearTimeout(stopObserving);
      observer.disconnect();
    };
  }, []);

  return null;
}
