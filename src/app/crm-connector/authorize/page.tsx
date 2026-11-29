import { auth } from "@/auth";
import { redirect, notFound } from "next/navigation";
import { defaultLocale, isLocale, LOCALE_COOKIE } from "@/i18n/config";
import { cookies, headers } from "next/headers";
import { getTranslations } from "next-intl/server";
import {
  authorizationRequest,
  connectorContext,
  issueCode,
} from "@/lib/crm/mcp/oauth";
import {
  isConnectorHost,
  isConnectorActionOrigin,
} from "@/lib/crm/mcp/browserOrigin";
import { appOrigin } from "@/lib/http/publicOrigin";

export default async function Consent({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const request = await authorizationRequest(await searchParams);
  if (!request) notFound();
  const { params, client } = request;
  const callback =
    "/crm-connector/authorize?" + new URLSearchParams(params).toString();
  if (!isConnectorHost(await headers())) redirect(appOrigin() + callback);
  const session = await auth();
  if (!session?.user?.id)
    redirect("/signin?callbackUrl=" + encodeURIComponent(callback));
  const userId = session.user.id;
  const sessionVersion = session.user.sessionVersion;
  const t = await getTranslations("crmConnector");
  if (!(await connectorContext(userId)))
    return <main className="mp-page">{t("denied")}</main>;
  async function decide(form: FormData) {
    "use server";
    if (
      !isConnectorActionOrigin(await headers()) ||
      sessionVersion === undefined ||
      (await auth())?.user?.id !== userId
    )
      notFound();
    const dest = new URL(params.redirect_uri);
    dest.searchParams.set("state", params.state);
    if (form.get("decision") === "allow") {
      const preference = (await cookies()).get(LOCALE_COOKIE)?.value;
      const code = await issueCode(
        userId,
        sessionVersion,
        params,
        isLocale(preference) ? preference : defaultLocale,
      );
      if (!code) notFound();
      dest.searchParams.set("code", code);
    } else dest.searchParams.set("error", "access_denied");
    redirect(dest.toString());
  }
  return (
    <main className="mx-auto max-w-lg space-y-4 p-6">
      <h1 className="mp-page-title">{t("consent", { client: client.name })}</h1>
      <p>{t("identity", { email: session.user.email ?? "" })}</p>
      <p>{t("permissions")}</p>
      <p className="break-all">
        {t("destination", { uri: params.redirect_uri })}
      </p>
      <form action={decide} className="flex gap-4">
        <button
          className="rounded-full bg-ink px-4 py-2 text-bone"
          name="decision"
          value="allow"
        >
          {t("allow")}
        </button>
        <button name="decision" value="deny">
          {t("deny")}
        </button>
      </form>
    </main>
  );
}
