"use client";

import { Check, Copy, KeyRound, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { api, describeApiError } from "@/lib/api-client";
import { useTranslation } from "@/lib/i18n/context";
import type { Space } from "@/types/api";

export interface ApiTokenRow {
  id: string;
  name: string;
  prefix: string;
  scope: "read" | "write";
  space_keys: string[];
  created_by_id: string | null;
  created_by_name: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  last_used_ip: string | null;
  created_at: string;
}

interface ApiTokenCreated extends ApiTokenRow {
  token: string;
}

export function ApiTokensManager({
  initialTokens,
  spaces,
}: {
  initialTokens: ApiTokenRow[];
  spaces: Space[];
}) {
  const { locale } = useTranslation();
  const vi = locale === "vi";
  const [tokens, setTokens] = useState<ApiTokenRow[]>(initialTokens);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"read" | "write">("read");
  const [selectedSpaces, setSelectedSpaces] = useState<string[]>([]);
  const [expiresInDays, setExpiresInDays] = useState<string>("365");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdToken, setCreatedToken] = useState<ApiTokenCreated | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const toggleSpace = (key: string) => {
    setSelectedSpaces((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const days = expiresInDays.trim() ? Number(expiresInDays.trim()) : null;
      const res = await api.post<ApiTokenCreated>("/api/v1/admin/api-tokens", {
        name: name.trim(),
        scope,
        space_keys: selectedSpaces,
        expires_in_days: days && Number.isFinite(days) && days > 0 ? Math.floor(days) : null,
      });
      setCreatedToken(res);
      setCopied(false);
      setTokens((prev) => [res, ...prev]);
      setName("");
      setSelectedSpaces([]);
    } catch (err) {
      setError(
        describeApiError(
          err,
          vi ? "Không tạo được API Token." : "Could not create API token.",
        ),
      );
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (token: ApiTokenRow) => {
    const ok = window.confirm(
      vi
        ? `Thu hồi token "${token.name}" (${token.prefix}…)? Ứng dụng đang dùng token này sẽ mất quyền kết nối ngay lập tức.`
        : `Revoke token "${token.name}" (${token.prefix}…)? Integrations using it will lose access immediately.`,
    );
    if (!ok) return;
    setRevokingId(token.id);
    setError(null);
    try {
      await api.delete(`/api/v1/admin/api-tokens/${token.id}`);
      const now = new Date().toISOString();
      setTokens((prev) =>
        prev.map((item) =>
          item.id === token.id ? { ...item, revoked_at: now } : item,
        ),
      );
    } catch (err) {
      setError(
        describeApiError(
          err,
          vi ? "Không thu hồi được token." : "Could not revoke token.",
        ),
      );
    } finally {
      setRevokingId(null);
    }
  };

  const copyToken = async () => {
    if (!createdToken) return;
    try {
      await navigator.clipboard.writeText(createdToken.token);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback: user can select directly from input.
    }
  };

  const formatDate = (iso: string | null) => {
    if (!iso) return "—";
    try {
      return new Intl.DateTimeFormat(vi ? "vi-VN" : "en-US", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  };

  return (
    <div className="space-y-6">
      {createdToken && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 shadow-sm">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="font-semibold">
                {vi
                  ? `Đã tạo token "${createdToken.name}" — sao chép ngay, token chỉ hiển thị 1 lần!`
                  : `Created token "${createdToken.name}" — copy it now, it will not be shown again!`}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="border-border bg-background min-w-0 flex-1 overflow-x-auto rounded-md border px-3 py-2 font-mono text-xs select-all">
                  {createdToken.token}
                </code>
                <Button type="button" size="sm" onClick={() => void copyToken()}>
                  {copied ? <Check className="mr-1.5 h-3.5 w-3.5" /> : <Copy className="mr-1.5 h-3.5 w-3.5" />}
                  {copied ? (vi ? "Đã chép" : "Copied") : (vi ? "Sao chép" : "Copy")}
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => setCreatedToken(null)}>
                  {vi ? "Đóng" : "Dismiss"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <form
        onSubmit={(e) => void handleCreate(e)}
        className="border-border bg-surface space-y-4 rounded-xl border p-5 shadow-sm"
      >
        <div className="flex items-center gap-2">
          <KeyRound className="text-primary h-4 w-4" />
          <h3 className="font-semibold">
            {vi ? "Tạo Integration API Token mới" : "Create Integration API Token"}
          </h3>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          <div className="space-y-1.5">
            <label htmlFor="api-token-name" className="text-xs font-medium">
              {vi ? "Tên token" : "Token name"}
            </label>
            <input
              id="api-token-name"
              className="border-border bg-background w-full rounded-md border px-3 py-2 text-sm"
              placeholder={vi ? "vd: InfraPlot Production" : "e.g. InfraPlot Production"}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              required
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="api-token-scope" className="text-xs font-medium">
              {vi ? "Quyền hạn" : "Scope"}
            </label>
            <select
              id="api-token-scope"
              className="border-border bg-background w-full rounded-md border px-3 py-2 text-sm"
              value={scope}
              onChange={(e) => setScope(e.target.value === "write" ? "write" : "read")}
            >
              <option value="read">
                {vi ? "Chỉ đọc (Read-only)" : "Read-only"}
              </option>
              <option value="write">
                {vi ? "Đọc & tạo trang (Read + Write)" : "Read & create pages (Write)"}
              </option>
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="api-token-expiry" className="text-xs font-medium">
              {vi ? "Thời hạn (ngày, để trống = không hết hạn)" : "Expires in days (blank = never)"}
            </label>
            <input
              id="api-token-expiry"
              type="number"
              min={1}
              max={3650}
              className="border-border bg-background w-full rounded-md border px-3 py-2 text-sm"
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="text-xs font-medium">
            {vi
              ? "Phạm vi Space (không chọn = mọi Space đang hoạt động)"
              : "Allowed Spaces (leave empty for all active spaces)"}
          </div>
          <div className="flex flex-wrap gap-2">
            {spaces.map((space) => {
              const active = selectedSpaces.includes(space.key);
              return (
                <button
                  key={space.id}
                  type="button"
                  onClick={() => toggleSpace(space.key)}
                  className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-border bg-background text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <span className="font-mono">{space.key}</span> · {space.name}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex justify-end">
          <Button type="submit" disabled={creating || !name.trim()}>
            <Plus className="mr-1.5 h-4 w-4" />
            {creating
              ? vi
                ? "Đang tạo…"
                : "Creating…"
              : vi
                ? "Tạo API Token"
                : "Create API Token"}
          </Button>
        </div>
      </form>

      <div className="border-border bg-surface overflow-hidden rounded-xl border shadow-sm">
        <div className="border-border border-b px-5 py-3.5">
          <h3 className="font-semibold">
            {vi ? `Danh sách Token (${tokens.length})` : `Tokens (${tokens.length})`}
          </h3>
        </div>
        {tokens.length === 0 ? (
          <div className="text-muted-foreground p-8 text-center text-sm">
            {vi
              ? "Chưa có Integration API Token nào."
              : "No integration API tokens created yet."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-border bg-muted/40 border-b text-xs uppercase">
                <tr>
                  <th className="px-4 py-2.5">{vi ? "Tên" : "Name"}</th>
                  <th className="px-4 py-2.5">Prefix</th>
                  <th className="px-4 py-2.5">{vi ? "Quyền" : "Scope"}</th>
                  <th className="px-4 py-2.5">Spaces</th>
                  <th className="px-4 py-2.5">{vi ? "Dùng gần nhất" : "Last used"}</th>
                  <th className="px-4 py-2.5">{vi ? "Hết hạn" : "Expires"}</th>
                  <th className="px-4 py-2.5">{vi ? "Trạng thái" : "Status"}</th>
                  <th className="px-4 py-2.5 text-right">{vi ? "Thao tác" : "Actions"}</th>
                </tr>
              </thead>
              <tbody className="divide-border divide-y">
                {tokens.map((tok) => {
                  const expired =
                    !!tok.expires_at && new Date(tok.expires_at).getTime() <= Date.now();
                  const active = !tok.revoked_at && !expired;
                  return (
                    <tr key={tok.id}>
                      <td className="px-4 py-3 font-medium">
                        <div>{tok.name}</div>
                        {tok.created_by_name && (
                          <div className="text-muted-foreground text-xs">
                            {tok.created_by_name}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs">{tok.prefix}…</td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                            tok.scope === "write"
                              ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                              : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                          }`}
                        >
                          {tok.scope === "write" ? "Read + Write" : "Read-only"}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs">
                        {tok.space_keys.length === 0 ? (
                          <span className="text-muted-foreground">
                            {vi ? "Mọi Space" : "All spaces"}
                          </span>
                        ) : (
                          <span className="font-mono">{tok.space_keys.join(", ")}</span>
                        )}
                      </td>
                      <td className="text-muted-foreground px-4 py-3 text-xs">
                        {formatDate(tok.last_used_at)}
                        {tok.last_used_ip && (
                          <div className="font-mono text-[11px]">{tok.last_used_ip}</div>
                        )}
                      </td>
                      <td className="text-muted-foreground px-4 py-3 text-xs">
                        {tok.expires_at ? formatDate(tok.expires_at) : vi ? "Không hết hạn" : "Never"}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                            active
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {tok.revoked_at
                            ? vi
                              ? "Đã thu hồi"
                              : "Revoked"
                            : expired
                              ? vi
                                ? "Hết hạn"
                                : "Expired"
                              : vi
                                ? "Hoạt động"
                                : "Active"}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {!tok.revoked_at && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={revokingId === tok.id}
                            onClick={() => void handleRevoke(tok)}
                          >
                            <Trash2 className="mr-1 h-3.5 w-3.5" />
                            {vi ? "Thu hồi" : "Revoke"}
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
