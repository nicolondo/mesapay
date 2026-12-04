import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/lib/format";

export async function UnconfirmedDebitBadge({ date }: { date: Date }) {
  const t = await getTranslations("opAdmin");
  const locale = await getLocale() as Locale;
  return (
    <span className="inline-block rounded border border-[#C98A2E]/50 bg-[#C98A2E]/15 px-2 py-1 text-xs font-medium text-[#7F5A1F]">
      {t("unconfirmedDebit", { date: formatDate(date, { locale }) })}
    </span>
  );
}
