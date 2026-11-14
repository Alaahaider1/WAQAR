'use client';

import { createContext, useContext, useMemo } from 'react';
import type { Product } from '@/lib/data/products';

type CatalogContextValue = {
  products: Product[];
  available: boolean;
};

const CatalogContext = createContext<CatalogContextValue | null>(null);

export function CatalogProvider({
  products,
  available,
  children,
}: {
  products: Product[];
  available: boolean;
  children: React.ReactNode;
}) {
  const value = useMemo(() => ({ products, available }), [products, available]);
  return <CatalogContext.Provider value={value}>{children}</CatalogContext.Provider>;
}

export function useCatalogProducts(): Product[] {
  const ctx = useContext(CatalogContext);
  if (!ctx) {
    throw new Error('useCatalogProducts must be used within CatalogProvider');
  }
  return ctx.products;
}

export function useCatalogAvailable(): boolean {
  const ctx = useContext(CatalogContext);
  if (!ctx) {
    throw new Error('useCatalogAvailable must be used within CatalogProvider');
  }
  return ctx.available;
}
