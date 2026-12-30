"""API tests for Integration Service API tokens and `/api/v1/integration/*`."""

from __future__ import annotations

import uuid

import pytest
from httpx import AsyncClient


@pytest.mark.asyncio
async def test_api_token_lifecycle_and_integration_endpoints(
    client: AsyncClient,
    api_access_token: str,
    api_member_access_token: str,
) -> None:
    admin_headers = {"Authorization": f"Bearer {api_access_token}"}
    member_headers = {"Authorization": f"Bearer {api_member_access_token}"}

    # Non-admin cannot list or create integration tokens.
    assert (await client.get("/api/v1/admin/api-tokens", headers=member_headers)).status_code == 403
    assert (
        await client.post(
            "/api/v1/admin/api-tokens",
            headers=member_headers,
            json={"name": "Member Attempt", "scope": "read"},
        )
    ).status_code == 403

    # Create two spaces to verify space_keys scoping.
    key_a = f"OPS{uuid.uuid4().hex[:5].upper()}"
    key_b = f"SEC{uuid.uuid4().hex[:5].upper()}"
    r_a = await client.post(
        "/api/v1/spaces",
        headers=admin_headers,
        json={"key": key_a, "name": "Operations", "description": "Ops docs"},
    )
    assert r_a.status_code == 201
    r_b = await client.post(
        "/api/v1/spaces",
        headers=admin_headers,
        json={"key": key_b, "name": "Secret Space", "description": "Hidden"},
    )
    assert r_b.status_code == 201

    # Seed root + child page in space A.
    p_root = await client.post(
        f"/api/v1/spaces/{key_a}/pages",
        headers=admin_headers,
        json={"title": "Runbooks Root", "content": "<p>Root overview</p>"},
    )
    assert p_root.status_code == 201
    root_id = p_root.json()["id"]
    p_child = await client.post(
        f"/api/v1/spaces/{key_a}/pages",
        headers=admin_headers,
        json={"title": "DB Failover", "parent_id": root_id, "content": "<p>Run failover script</p>"},
    )
    assert p_child.status_code == 201
    child_id = p_child.json()["id"]
    child_slug = p_child.json()["slug"]
    p_other = await client.post(
        f"/api/v1/spaces/{key_a}/pages",
        headers=admin_headers,
        json={"title": "Unrelated Page", "content": "<p>Other</p>"},
    )
    assert p_other.status_code == 201

    # Create read-only token scoped to space A.
    tok_read_resp = await client.post(
        "/api/v1/admin/api-tokens",
        headers=admin_headers,
        json={"name": "InfraPlot RO", "scope": "read", "space_keys": [key_a], "expires_in_days": 30},
    )
    assert tok_read_resp.status_code == 201
    tok_read = tok_read_resp.json()
    assert tok_read["token"].startswith("whk_")
    ro_headers = {"Authorization": f"Bearer {tok_read['token']}"}

    # Integration /me lists only space A.
    me_resp = await client.get("/api/v1/integration/me", headers=ro_headers)
    assert me_resp.status_code == 200
    me_data = me_resp.json()
    assert me_data["scope"] == "read"
    assert [s["key"] for s in me_data["spaces"]] == [key_a]

    # Integration token cannot access regular admin endpoints.
    assert (await client.get("/api/v1/admin/api-tokens", headers=ro_headers)).status_code == 401

    # Space B is forbidden for this token.
    assert (
        await client.get(f"/api/v1/integration/spaces/{key_b}/pages", headers=ro_headers)
    ).status_code == 403

    # Subtree listing returns only root + child (not Unrelated Page).
    sub_resp = await client.get(
        f"/api/v1/integration/spaces/{key_a}/pages",
        headers=ro_headers,
        params={"root_page_id": root_id},
    )
    assert sub_resp.status_code == 200
    titles = {p["title"] for p in sub_resp.json()["pages"]}
    assert titles == {"Runbooks Root", "DB Failover"}

    # Search filter works.
    q_resp = await client.get(
        f"/api/v1/integration/spaces/{key_a}/pages",
        headers=ro_headers,
        params={"q": "failover"},
    )
    assert q_resp.status_code == 200
    assert [p["title"] for p in q_resp.json()["pages"]] == ["DB Failover"]

    # Fetch detail by slug and by ID.
    by_slug = await client.get(
        f"/api/v1/integration/spaces/{key_a}/pages/{child_slug}", headers=ro_headers
    )
    assert by_slug.status_code == 200
    assert by_slug.json()["id"] == child_id
    assert "failover script" in by_slug.json()["content_text"]

    by_id = await client.get(f"/api/v1/integration/pages/{child_id}", headers=ro_headers)
    assert by_id.status_code == 200
    assert by_id.json()["url_path"] == f"/spaces/{key_a}/pages/{child_slug}"

    # Read-only token cannot create pages.
    assert (
        await client.post(
            f"/api/v1/integration/spaces/{key_a}/pages",
            headers=ro_headers,
            json={"title": "Blocked", "content_markdown": "# Nope"},
        )
    ).status_code == 403

    # Create write-scoped token and create a page via integration API.
    tok_write_resp = await client.post(
        "/api/v1/admin/api-tokens",
        headers=admin_headers,
        json={"name": "InfraPlot RW", "scope": "write", "space_keys": [key_a]},
    )
    assert tok_write_resp.status_code == 201
    rw_headers = {"Authorization": f"Bearer {tok_write_resp.json()['token']}"}

    created_page = await client.post(
        f"/api/v1/integration/spaces/{key_a}/pages",
        headers=rw_headers,
        json={
            "title": "Incident Checklist",
            "parent_id": root_id,
            "content_markdown": "# Steps\n- Check health\n- Restart service",
        },
    )
    assert created_page.status_code == 201
    created_data = created_page.json()
    assert created_data["space_key"] == key_a
    assert created_data["url_path"].startswith(f"/spaces/{key_a}/pages/")

    # Revoking token immediately blocks further calls.
    revoke_resp = await client.delete(
        f"/api/v1/admin/api-tokens/{tok_read['id']}", headers=admin_headers
    )
    assert revoke_resp.status_code == 204
    assert (await client.get("/api/v1/integration/me", headers=ro_headers)).status_code == 401
