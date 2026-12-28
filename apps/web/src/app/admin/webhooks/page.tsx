import type { Metadata } from "next";
import { PageHeader } from "@/components/ui";
import { requestMessages } from "@/i18n/server";
import { Text } from "@/i18n/text";
import { WebhooksAdminView } from "./webhooks-admin-view";

export async function generateMetadata(): Promise<Metadata> {
  const m = await requestMessages();
  return { title: `${m.adminSections.webhooks} · ${m.frame.administration} · Tayyar` };
}

export default function AdminWebhooksPage() {
  return (
    <>
      <PageHeader title={<Text section="adminSections" id="webhooks" />} description={<Text section="admin" id="webhooksDescription" />} />
      <WebhooksAdminView />
    </>
  );
}
