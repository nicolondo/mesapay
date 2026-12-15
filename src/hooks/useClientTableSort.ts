"use client";

import { useCallback, useMemo, useState } from "react";
import { cycleTableSort, type TableSort } from "@/lib/tableSort";

/** Orden en estado local (listas que no usan URL). */
export function useClientTableSort<C extends string>(defaultSort: TableSort<C> = null) {
  const [sort, setSort] = useState<TableSort<C>>(defaultSort);
  const toggle = useCallback((column: C) => {
    setSort((prev) => cycleTableSort(prev, column));
  }, []);
  return useMemo(() => ({ sort, setSort, toggle }), [sort, toggle]);
}