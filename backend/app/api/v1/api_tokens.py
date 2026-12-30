"""Scoped Integration API tokens and read/write integration endpoints.

Admin routes (`/api/v1/admin/api-tokens`) are System Admin only.
Integration routes (`/api/v1/integration/*`) authenticate ONLY via `Authorization: Bearer whk_...`
and never expose admin, user, chat, backup, or NAS endpoints.
"""

from __future__ import annotations

import hashlib
import html
import re
import secrets
import uuid
from collections import deque
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.api.deps import ClientInfoDep, CurrentSuperuser, DbSession, Impersonator
from app.core.exceptions import (
    AuthenticationError,
    NotFoundError,
    PermissionDeniedError,
    ValidationError,
)
from app.models.api_token import ApiToken
from app.models.audit import AuditAction
from app.models.page import INVALID_IMPORT_ACTOR_LABEL, WikiPage
from app.models.site_settings import SINGLETON_ID, SiteSettings
from app.models.space import Space, SpaceStatus
from app.models.user import User
from app.modules.pages.service import PageService
from app.services.audit import AuditService

TOKEN_PREFIX = "whk_"  # noqa: S105
_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")

admin_router = APIRouter(prefix="/admin/api-tokens", tags=["api-tokens"])
integration_router = APIRouter(prefix="/integration", tags=["integration"])


class ApiTokenCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    scope: Literal["read", "write"] = "read"
    space_keys: list[str] = Field(default_factory=list, max_length=200)
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)


class ApiTokenRead(BaseModel):
    id: uuid.UUID
    name: str
    prefix: str
    scope: Literal["read", "write"]
    space_keys: list[str]
    created_by_id: uuid.UUID | None
    created_by_name: str | None
    expires_at: datetime | None
    revoked_at: datetime | None
    last_used_at: datetime | None
    last_used_ip: str | None
    created_at: datetime


class ApiTokenCreated(ApiTokenRead):
    token: str


class IntegrationSpaceRead(BaseModel):
    id: uuid.UUID
    key: str
    name: str
    description: str
    icon: str | None = None


class IntegrationMeRead(BaseModel):
    token_id: uuid.UUID
    name: str
    scope: Literal["read", "write"]
    space_keys: list[str]
    site_name: str
    spaces: list[IntegrationSpaceRead]


class IntegrationSpaceMeta(BaseModel):
    id: uuid.UUID
    key: str
    name: str


class IntegrationPageSummary(BaseModel):
    id: uuid.UUID
    space_key: str
    parent_id: uuid.UUID | None
    slug: str
    title: str
    status: str
    updated_at: datetime
    updated_by_name: str | None
    position: int
    excerpt: str


class IntegrationSpacePagesRead(BaseModel):
    space: IntegrationSpaceMeta
    pages: list[IntegrationPageSummary]


class IntegrationPageDetail(BaseModel):
    id: uuid.UUID
    space_key: str
    space_name: str
    parent_id: uuid.UUID | None
    slug: str
    title: str
    status: str
    content_html: str
    content_text: str
    updated_at: datetime
    updated_by_name: str | None
    url_path: str


class IntegrationPageCreate(BaseModel):
    title: str = Field(min_length=1, max_length=255)
    parent_id: uuid.UUID | None = None
    content_markdown: str = Field(default="", max_length=200_000)


class IntegrationPageCreated(BaseModel):
    id: uuid.UUID
    space_key: str
    slug: str
    title: str
    url_path: str


def _hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _to_token_read(row: ApiToken) -> ApiTokenRead:
    creator_name: str | None = None
    if row.created_by is not None:
        creator_name = row.created_by.full_name or row.created_by.username
    return ApiTokenRead(
        id=row.id,
        name=row.name,
        prefix=row.prefix,
        scope="write" if row.scope == "write" else "read",
        space_keys=list(row.space_keys or []),
        created_by_id=row.created_by_id,
        created_by_name=creator_name,
        expires_at=row.expires_at,
        revoked_at=row.revoked_at,
        last_used_at=row.last_used_at,
        last_used_ip=row.last_used_ip,
        created_at=row.created_at,
    )


def _strip_html(raw: str) -> str:
    plain = html.unescape(_TAG_RE.sub(" ", raw or ""))
    return _WS_RE.sub(" ", plain).strip()


def _author_name(page: WikiPage) -> str | None:
    if page.updated_by is not None:
        return page.updated_by.full_name or page.updated_by.username
    if page.updated_by_label and page.updated_by_label != INVALID_IMPORT_ACTOR_LABEL:
        return page.updated_by_label
    if page.created_by is not None:
        return page.created_by.full_name or page.created_by.username
    if page.created_by_label and page.created_by_label != INVALID_IMPORT_ACTOR_LABEL:
        return page.created_by_label
    return None


def _markdown_to_html(md: str) -> str:
    """Lightweight safe Markdown -> HTML converter for integration-created pages."""
    lines = (md or "").splitlines()
    out: list[str] = []
    in_code = False
    code_buf: list[str] = []
    in_list = False

    def close_list() -> None:
        nonlocal in_list
        if in_list:
            out.append("</ul>")
            in_list = False

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("```"):
            close_list()
            if in_code:
                out.append(f"<pre><code>{html.escape(chr(10).join(code_buf))}</code></pre>")
                code_buf = []
                in_code = False
            else:
                in_code = True
            continue
        if in_code:
            code_buf.append(line)
            continue
        if not stripped:
            close_list()
            continue
        if stripped.startswith("### "):
            close_list()
            out.append(f"<h3>{html.escape(stripped[4:].strip())}</h3>")
        elif stripped.startswith("## "):
            close_list()
            out.append(f"<h2>{html.escape(stripped[3:].strip())}</h2>")
        elif stripped.startswith("# "):
            close_list()
            out.append(f"<h1>{html.escape(stripped[2:].strip())}</h1>")
        elif stripped.startswith("- ") or stripped.startswith("* "):
            if not in_list:
                out.append("<ul>")
                in_list = True
            out.append(f"<li>{html.escape(stripped[2:].strip())}</li>")
        else:
            close_list()
            out.append(f"<p>{html.escape(stripped)}</p>")
    if in_code:
        out.append(f"<pre><code>{html.escape(chr(10).join(code_buf))}</code></pre>")
    close_list()
    return "\n".join(out)


async def get_integration_token(
    request: Request,
    session: DbSession,
    client: ClientInfoDep,
) -> ApiToken:
    header = request.headers.get("Authorization")
    if not header:
        raise AuthenticationError("Integration bearer token is required.")
    scheme, _, value = header.partition(" ")
    raw = value.strip()
    if scheme.lower() != "bearer" or not raw.startswith(TOKEN_PREFIX):
        raise AuthenticationError("Invalid integration token.")
    digest = _hash_token(raw)
    token = await session.scalar(select(ApiToken).where(ApiToken.token_hash == digest))
    if token is None or token.revoked_at is not None:
        raise AuthenticationError("Integration token is invalid or revoked.")
    now = datetime.now(UTC)
    if token.expires_at is not None and token.expires_at <= now:
        raise AuthenticationError("Integration token has expired.")
    if token.last_used_at is None or (now - token.last_used_at) > timedelta(minutes=1):
        token.last_used_at = now
        if client.ip:
            token.last_used_ip = client.ip[:64]
    return token


IntegrationTokenDep = Annotated[ApiToken, Depends(get_integration_token)]


def _require_space_allowed(token: ApiToken, space_key: str) -> None:
    allowed = [k.strip().upper() for k in (token.space_keys or []) if k.strip()]
    if allowed and space_key.strip().upper() not in allowed:
        raise PermissionDeniedError("This integration token cannot access the requested space.")


@admin_router.get("", response_model=list[ApiTokenRead], summary="List integration API tokens")
async def list_api_tokens(
    _admin: CurrentSuperuser,
    session: DbSession,
) -> list[ApiTokenRead]:
    rows = list(await session.scalars(select(ApiToken).order_by(ApiToken.created_at.desc())))
    return [_to_token_read(row) for row in rows]


@admin_router.post(
    "",
    response_model=ApiTokenCreated,
    status_code=status.HTTP_201_CREATED,
    summary="Create an integration API token",
)
async def create_api_token(
    payload: ApiTokenCreate,
    admin: CurrentSuperuser,
    session: DbSession,
    client: ClientInfoDep,
    impersonator: Impersonator,
) -> ApiTokenCreated:
    name = payload.name.strip()
    if not name:
        raise ValidationError("Token name cannot be empty.")
    keys: list[str] = []
    for key in payload.space_keys:
        cleaned = key.strip()
        if cleaned and cleaned not in keys:
            keys.append(cleaned)
    if keys:
        found = set(
            await session.scalars(
                select(Space.key).where(Space.key.in_(keys), Space.status == SpaceStatus.active)
            )
        )
        missing = [k for k in keys if k not in found]
        if missing:
            raise ValidationError(f"Unknown or archived spaces: {', '.join(missing)}")

    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    expires_at = (
        datetime.now(UTC) + timedelta(days=payload.expires_in_days)
        if payload.expires_in_days is not None
        else None
    )
    row = ApiToken(
        name=name,
        prefix=raw[:12],
        token_hash=_hash_token(raw),
        scope=payload.scope,
        space_keys=keys,
        created_by_id=admin.id,
        expires_at=expires_at,
    )
    session.add(row)
    await session.flush()
    await AuditService(session, actor=admin, client=client, impersonator=impersonator).record(
        AuditAction.api_token_created,
        entity_type="api_token",
        entity_id=row.id,
        entity_label=row.name,
        details={"scope": row.scope, "space_keys": row.space_keys, "prefix": row.prefix},
    )
    await session.refresh(row)
    base = _to_token_read(row)
    return ApiTokenCreated(**base.model_dump(), token=raw)


@admin_router.delete(
    "/{token_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Revoke an integration API token",
)
async def revoke_api_token(
    token_id: uuid.UUID,
    admin: CurrentSuperuser,
    session: DbSession,
    client: ClientInfoDep,
    impersonator: Impersonator,
) -> None:
    row = await session.get(ApiToken, token_id)
    if row is None:
        raise NotFoundError("API token not found.")
    if row.revoked_at is None:
        row.revoked_at = datetime.now(UTC)
        await AuditService(session, actor=admin, client=client, impersonator=impersonator).record(
            AuditAction.api_token_revoked,
            entity_type="api_token",
            entity_id=row.id,
            entity_label=row.name,
            details={"prefix": row.prefix},
        )


@integration_router.get(
    "/me",
    response_model=IntegrationMeRead,
    summary="Describe the integration token and accessible spaces",
)
async def integration_me(
    token: IntegrationTokenDep,
    session: DbSession,
) -> IntegrationMeRead:
    settings = await session.get(SiteSettings, SINGLETON_ID)
    site_name = (settings.site_name if settings and settings.site_name else None) or "WikiHub"
    allowed = [k.strip().upper() for k in (token.space_keys or []) if k.strip()]
    spaces = list(
        await session.scalars(
            select(Space).where(Space.status == SpaceStatus.active).order_by(Space.name.asc())
        )
    )
    visible = [
        IntegrationSpaceRead(
            id=space.id,
            key=space.key,
            name=space.name,
            description=space.description or "",
            icon=space.icon,
        )
        for space in spaces
        if not allowed or space.key.upper() in allowed
    ]
    return IntegrationMeRead(
        token_id=token.id,
        name=token.name,
        scope="write" if token.scope == "write" else "read",
        space_keys=list(token.space_keys or []),
        site_name=site_name,
        spaces=visible,
    )


@integration_router.get(
    "/spaces/{key}/pages",
    response_model=IntegrationSpacePagesRead,
    summary="List pages in a space for integration clients",
)
async def integration_space_pages(
    key: str,
    token: IntegrationTokenDep,
    session: DbSession,
    root_page_id: uuid.UUID | None = Query(default=None),
    q: str | None = Query(default=None, max_length=200),
) -> IntegrationSpacePagesRead:
    space = await session.scalar(
        select(Space).where(Space.key == key, Space.status == SpaceStatus.active)
    )
    if space is None:
        raise NotFoundError("Space not found.")
    _require_space_allowed(token, space.key)

    pages = list(
        await session.scalars(
            select(WikiPage)
            .where(WikiPage.space_id == space.id)
            .order_by(WikiPage.title.asc())
        )
    )
    if root_page_id is not None:
        by_parent: dict[uuid.UUID | None, list[WikiPage]] = {}
        by_id: dict[uuid.UUID, WikiPage] = {}
        for page in pages:
            by_id[page.id] = page
            by_parent.setdefault(page.parent_id, []).append(page)
        root = by_id.get(root_page_id)
        if root is None:
            raise NotFoundError("Root page not found in this space.")
        included: list[WikiPage] = []
        queue: deque[WikiPage] = deque([root])
        while queue:
            cur = queue.popleft()
            included.append(cur)
            for child in by_parent.get(cur.id, []):
                queue.append(child)
        pages = included

    needle = (q or "").strip().lower()
    items: list[IntegrationPageSummary] = []
    for idx, page in enumerate(pages):
        plain = _strip_html(page.content)
        if needle and needle not in page.title.lower() and needle not in plain.lower():
            continue
        excerpt = (plain[:197] + "…") if len(plain) > 200 else plain
        status_val = str((page.properties or {}).get("status") or "published")
        items.append(
            IntegrationPageSummary(
                id=page.id,
                space_key=space.key,
                parent_id=page.parent_id,
                slug=page.slug,
                title=page.title,
                status=status_val,
                updated_at=page.updated_at,
                updated_by_name=_author_name(page),
                position=idx,
                excerpt=excerpt,
            )
        )
    return IntegrationSpacePagesRead(
        space=IntegrationSpaceMeta(id=space.id, key=space.key, name=space.name),
        pages=items,
    )


def _to_page_detail(space: Space, page: WikiPage) -> IntegrationPageDetail:
    plain = _strip_html(page.content)
    status_val = str((page.properties or {}).get("status") or "published")
    return IntegrationPageDetail(
        id=page.id,
        space_key=space.key,
        space_name=space.name,
        parent_id=page.parent_id,
        slug=page.slug,
        title=page.title,
        status=status_val,
        content_html=page.content or "",
        content_text=plain,
        updated_at=page.updated_at,
        updated_by_name=_author_name(page),
        url_path=f"/spaces/{space.key}/pages/{page.slug}",
    )


@integration_router.get(
    "/spaces/{key}/pages/{slug}",
    response_model=IntegrationPageDetail,
    summary="Read a WikiHub page by space key and slug",
)
async def integration_page_by_slug(
    key: str,
    slug: str,
    token: IntegrationTokenDep,
    session: DbSession,
) -> IntegrationPageDetail:
    space = await session.scalar(
        select(Space).where(Space.key == key, Space.status == SpaceStatus.active)
    )
    if space is None:
        raise NotFoundError("Space not found.")
    _require_space_allowed(token, space.key)
    page = await session.scalar(
        select(WikiPage).where(WikiPage.space_id == space.id, WikiPage.slug == slug)
    )
    if page is None:
        raise NotFoundError("Page not found.")
    return _to_page_detail(space, page)


@integration_router.get(
    "/pages/{page_id}",
    response_model=IntegrationPageDetail,
    summary="Read a WikiHub page by page ID",
)
async def integration_page_by_id(
    page_id: uuid.UUID,
    token: IntegrationTokenDep,
    session: DbSession,
) -> IntegrationPageDetail:
    page = await session.get(WikiPage, page_id)
    if page is None:
        raise NotFoundError("Page not found.")
    space = await session.get(Space, page.space_id)
    if space is None or space.status != SpaceStatus.active:
        raise NotFoundError("Space not found.")
    _require_space_allowed(token, space.key)
    return _to_page_detail(space, page)


@integration_router.post(
    "/spaces/{key}/pages",
    response_model=IntegrationPageCreated,
    status_code=status.HTTP_201_CREATED,
    summary="Create a page in a space using a write-scoped integration token",
)
async def integration_create_page(
    key: str,
    payload: IntegrationPageCreate,
    token: IntegrationTokenDep,
    session: DbSession,
    client: ClientInfoDep,
) -> IntegrationPageCreated:
    if token.scope != "write":
        raise PermissionDeniedError("Write scope is required to create pages.")
    space = await session.scalar(
        select(Space).where(Space.key == key, Space.status == SpaceStatus.active)
    )
    if space is None:
        raise NotFoundError("Space not found.")
    _require_space_allowed(token, space.key)

    title = payload.title.strip()
    if not title:
        raise ValidationError("Page title cannot be empty.")
    if payload.parent_id is not None:
        parent = await session.get(WikiPage, payload.parent_id)
        if parent is None or parent.space_id != space.id:
            raise NotFoundError("Parent page not found in this space.")

    actor: User | None = None
    if token.created_by_id is not None:
        candidate = await session.get(User, token.created_by_id)
        if candidate is not None and candidate.is_active:
            actor = candidate
    if actor is None:
        actor = await session.scalar(
            select(User).where(User.is_superuser.is_(True), User.is_active.is_(True)).limit(1)
        )

    slug = await PageService(session).unique_slug(space, title)
    html_body = _markdown_to_html(payload.content_markdown)
    page = WikiPage(
        space_id=space.id,
        parent_id=payload.parent_id,
        title=title,
        slug=slug,
        content=html_body,
        content_format="html",
        properties={"status": "published"},
        created_by_id=actor.id if actor else None,
        updated_by_id=actor.id if actor else None,
    )
    session.add(page)
    await session.flush()
    await AuditService(session, actor=actor, client=client).record(
        AuditAction.page_created,
        entity_type="page",
        entity_id=page.id,
        entity_label=page.title,
        details={"space_key": space.key, "via_api_token": token.name, "prefix": token.prefix},
    )
    return IntegrationPageCreated(
        id=page.id,
        space_key=space.key,
        slug=page.slug,
        title=page.title,
        url_path=f"/spaces/{space.key}/pages/{page.slug}",
    )
