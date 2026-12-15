import Link from "next/link";
import { useTranslations } from "next-intl";

export function BackToMenu({ href }: { href: string }) {
  const t = useTranslations("customerAuth");
  return (
    <Link
      href={href}
      className="-mt-3 mb-2 inline-flex min-h-11 items-center gap-1.5 rounded text-sm text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-terracotta"
    >
      <span aria-hidden="true">←</span>
      {t("backToMenu")}
    </Link>
  );
}
