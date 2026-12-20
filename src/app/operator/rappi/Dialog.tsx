"use client";
import { useEffect, useRef, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Icon } from "@/components/ui/Icon";
import { scrollDialogShell, scrollDialogStickyHeaderOpP4Wrap, scrollDialogBodyScroll, scrollDialogStickyFooterOp } from "@/components/ui/scrollDialogStickyHeader";

export function Dialog({ title, close, children, footer, submit, busy }: {
  title: string; close: () => void; children: ReactNode; footer: ReactNode;
  submit: (form: FormData) => void; busy: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const t = useTranslations("rappi");
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog aria-label={title} ref={dialog} className="rp-modal overflow-hidden" onCancel={e => {
    e.preventDefault(); if (!busy) close();
  }}>
    <form className={scrollDialogShell} onSubmit={e => {
      e.preventDefault();
      if (!busy) submit(new FormData(e.currentTarget));
    }}>
      <header className={scrollDialogStickyHeaderOpP4Wrap}>
        <h2>{title}</h2>
        <button type="button" aria-label={t("close")} disabled={busy} className="rp-close" onClick={close}><Icon name="close"/></button>
      </header>
      <div className={scrollDialogBodyScroll + " rp-body"}>{children}</div>
      <footer className={scrollDialogStickyFooterOp + " rp-actions"}>{footer}</footer>
    </form>
  </dialog>;
}
