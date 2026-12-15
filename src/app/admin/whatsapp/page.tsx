import { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { hasPanelAccess } from "@/lib/whatsapp/panel/access";
import { connectionView } from "@/lib/whatsapp/panel/connection";
import { WhatsappWorkspace } from "./WhatsappWorkspace";
import "./whatsapp.css";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  const t = await getTranslations("adminWhatsapp");
  return { title: t("title") };
}

export default async function WhatsappPage() {
  const session = await auth();
  if (!session?.user) redirect("/signin?callbackUrl=/admin/whatsapp");
  if (session.user.role !== "platform_admin") redirect("/");
  // Otro administrador no ve que el buzón existe: para él no hay página.
  if (!await hasPanelAccess(session.user.role, session.user.id)) notFound();

  const connection = await connectionView();
  // Si no hay conexión ni chats todavía, lo primero es vincular.
  const hasChats = await db.waChat.findFirst({ where: { kind: "individual" }, select: { id: true } });
  const initialView = connection.state === "open" || hasChats ? "chats" : "conexion";
  return (
    <Suspense>
      <WhatsappWorkspace initialView={initialView} initialConnection={connection} />
    </Suspense>
  );
}
