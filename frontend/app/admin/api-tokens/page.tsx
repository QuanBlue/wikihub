import type { Metadata } from "next";

import { ApiTokensManager, type ApiTokenRow } from "@/components/admin/api-tokens-manager";
import { getCurrentUser } from "@/lib/auth";
import { getServerLocale } from "@/lib/i18n/server";
import { serverGet } from "@/lib/server-api";
import type { Space } from "@/types/api";

export const metadata: Metadata = { title: "API Tokens" };
export const dynamic = "force-dynamic";

export default async function AdminApiTokensPage() {
  const [me, { locale, t }] = await Promise.all([
    getCurrentUser(),
    getServerLocale(),
  ]);
  const isSystemAdmin =
    me?.is_superuser || me?.global_permissions.includes("system_admin");

  if (!me || !isSystemAdmin) {
    return (
      <div className="border-border bg-surface rounded-xl border p-6 shadow-sm">
        <p className="font-semibold">
          {t("adminShared.permissionRequiredTitle")}
        </p>
        <p className="text-muted-foreground mt-1 text-sm">
          {locale === "vi"
            ? "Chỉ Quản trị hệ thống mới có thể quản lý Integration API Tokens."
            : "Only System Administrators can manage Integration API Tokens."}
        </p>
      </div>
    );
  }

  const [tokens, spaces] = await Promise.all([
    serverGet<ApiTokenRow[]>("/api/v1/admin/api-tokens"),
    serverGet<Space[]>("/api/v1/spaces?limit=200"),
  ]);

  return (
    <div className="space-y-6">
      <header className="border-border border-b pb-5">
        <p className="text-primary text-xs font-semibold tracking-[0.08em] uppercase">
          {t("nav.administration")}
        </p>
        <h2 className="mt-1 text-xl font-semibold tracking-tight">
          {locale === "vi" ? "Integration API Tokens" : "Integration API Tokens"}
        </h2>
        <p className="text-muted-foreground mt-1 max-w-2xl text-sm">
          {locale === "vi"
            ? "Tạo mã xác thực giới hạn theo Space và quyền đọc/ghi để kết nối an toàn với ứng dụng bên ngoài như InfraPlot."
            : "Create space-scoped read or write tokens so external tools such as InfraPlot can browse, preview, or create pages securely."}
        </p>
      </header>
      <ApiTokensManager initialTokens={tokens} spaces={spaces} />
    </div>
  );
}
