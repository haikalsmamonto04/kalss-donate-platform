import { NextRequest, NextResponse } from "next/server";
import { KalssStore } from "@/lib/store";

export async function GET(req: NextRequest) {
  const apiKey = req.nextUrl.searchParams.get("key") || "";
  if (!apiKey) {
    return NextResponse.json({ ok: false, error: "missing_api_key" }, { status: 400 });
  }
  const keyRecord = await KalssStore.findKey(apiKey);
  if (!keyRecord) {
    return NextResponse.json({ ok: false, error: "invalid_api_key" }, { status: 401 });
  }
  const state = await KalssStore.getSyncState(apiKey);
  return NextResponse.json({ ok: true, ...state });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const apiKey = body.key || body.apiKey || req.nextUrl.searchParams.get("key") || "";
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: "missing_api_key" }, { status: 400 });
    }
    const keyRecord = await KalssStore.findKey(apiKey);
    if (!keyRecord) {
      return NextResponse.json({ ok: false, error: "invalid_api_key" }, { status: 401 });
    }

    const action = String(body.action || "push_from_roblox");

    if (action === "save_config") {
      const saved = await KalssStore.saveSyncConfig(apiKey, body.config || {}, true);
      const state = await KalssStore.getSyncState(apiKey);
      return NextResponse.json({ ok: true, config: saved, donors: state.donors });
    }

    if (action === "reset_config") {
      const reset = await KalssStore.resetSyncConfig(apiKey);
      const state = await KalssStore.getSyncState(apiKey);
      return NextResponse.json({ ok: true, config: reset, donors: state.donors });
    }

    if (action === "upsert_donor") {
      const donor = body.donor || {};
      const username = String(donor.username || "").trim();
      if (!username) {
        return NextResponse.json({ ok: false, error: "username_required" }, { status: 400 });
      }
      let resolvedId = String(donor.userId || "").trim();
      let resolvedName = username;
      let resolvedDisplay = String(donor.displayName || username).trim();
      if (!resolvedId) {
        try {
          const r = await fetch("https://users.roblox.com/v1/usernames/users", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }),
          });
          if (r.ok) {
            const j = await r.json();
            const first = Array.isArray(j?.data) ? j.data[0] : null;
            if (first?.id) {
              resolvedId = String(first.id);
              resolvedName = String(first.name || username);
              resolvedDisplay = String(first.displayName || resolvedName);
            }
          }
        } catch {
          // Fallback: Roblox server will resolve via resolveUserId(username)
        }
      }
      const donors = await KalssStore.queueManualDonor(apiKey, {
        userId: resolvedId,
        username: resolvedName,
        displayName: resolvedDisplay,
        total: Number(donor.total) || 0,
      });
      return NextResponse.json({ ok: true, donors });
    }

    if (action === "delete_donor") {
      const donor = body.donor || {};
      const userId = String(donor.userId || "").trim();
      const username = String(donor.username || "").trim();
      if (!userId && !username) {
        return NextResponse.json({ ok: false, error: "donor_required" }, { status: 400 });
      }
      const donors = await KalssStore.deleteManualDonor(apiKey, { userId, username });
      return NextResponse.json({ ok: true, donors });
    }

    if (action === "force_push_all_donors") {
      const queued = await KalssStore.requeueAllDonors(apiKey);
      return NextResponse.json({ ok: true, queued });
    }

    if (action === "import_donors") {
      const rawList = Array.isArray(body.donors) ? body.donors : [];
      if (rawList.length === 0) {
        return NextResponse.json({ ok: false, error: "empty_import_list" }, { status: 400 });
      }
      if (rawList.length > 500) {
        return NextResponse.json({ ok: false, error: "max_500_donors_per_import" }, { status: 400 });
      }
      const mode: "merge" | "replace" = body.mode === "replace" ? "replace" : "merge";

      // Sanitize rows & batch-resolve missing Roblox userIds (100 per Roblox API batch)
      const parsed: Array<{ userId?: string; username: string; displayName?: string; total: number }> = [];
      const needResolve: string[] = [];

      for (const r of rawList) {
        if (!r || typeof r !== "object") continue;
        const username = String(r.username || r.Username || r.name || "").trim();
        const rawId = String(r.userId || r.UserId || r.userid || r.id || "").trim();
        const userId = /^\d+$/.test(rawId) ? rawId : "";
        const displayName = String(r.displayName || r.DisplayName || username).trim();
        const total = Math.max(0, Math.floor(Number(r.total ?? r.Total ?? r.amount ?? 0) || 0));
        if (!username && !userId) continue;
        parsed.push({ userId, username, displayName, total });
        if (!userId && username) needResolve.push(username);
      }

      if (needResolve.length > 0) {
        const resolvedMap = new Map<string, { id: string; name: string; displayName: string }>();
        for (let i = 0; i < needResolve.length; i += 100) {
          const chunk = needResolve.slice(i, i + 100);
          try {
            const resp = await fetch("https://users.roblox.com/v1/usernames/users", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ usernames: chunk, excludeBannedUsers: false }),
            });
            if (resp.ok) {
              const j = await resp.json();
              if (Array.isArray(j?.data)) {
                for (const u of j.data) {
                  if (u?.id && u?.requestedUsername) {
                    resolvedMap.set(String(u.requestedUsername).toLowerCase(), {
                      id: String(u.id),
                      name: String(u.name || u.requestedUsername),
                      displayName: String(u.displayName || u.name || u.requestedUsername),
                    });
                  }
                }
              }
            }
          } catch {
            // Fallback: Roblox server will resolve remaining usernames on sync
          }
        }
        for (const item of parsed) {
          if (!item.userId && item.username) {
            const hit = resolvedMap.get(item.username.toLowerCase());
            if (hit) {
              item.userId = hit.id;
              item.username = hit.name;
              if (!item.displayName || item.displayName === item.username) {
                item.displayName = hit.displayName;
              }
            }
          }
        }
      }

      const result = await KalssStore.bulkImportDonors(apiKey, parsed, mode);
      return NextResponse.json({
        ok: true,
        importedCount: result.importedCount,
        totalCount: result.donors.length,
        donors: result.donors,
      });
    }

    if (action === "push_from_roblox") {
      const incomingUniverseId = body.universeId ? String(body.universeId).trim() : "";
      if (
        keyRecord.universeId &&
        incomingUniverseId &&
        incomingUniverseId !== "0" &&
        keyRecord.universeId !== incomingUniverseId
      ) {
        return NextResponse.json({ ok: false, error: "universe_mismatch" }, { status: 403 });
      }
      if (
        keyRecord.universeId &&
        !keyRecord.verified &&
        incomingUniverseId === keyRecord.universeId
      ) {
        await KalssStore.markKeyVerified(apiKey);
      }

      const current = await KalssStore.getSyncState(apiKey);
      let nextConfig = current.config;
      if (body.config && !current.config.customizedByWeb) {
        nextConfig = await KalssStore.saveSyncConfig(apiKey, body.config, false);
      }

      // Acknowledge previously applied updates first
      const ackIds: string[] = Array.isArray(body.appliedSyncIds)
        ? body.appliedSyncIds.map((x: unknown) => String(x || "").trim()).filter(Boolean)
        : [];
      const existingPending = await KalssStore.getPendingDonorSync(apiKey);
      if (Array.isArray(body.donors)) {
        const incomingByUid = new Map<string, number>();
        for (const d of body.donors) {
          if (d?.userId) incomingByUid.set(String(d.userId), Number(d.total) || 0);
        }
        for (const p of existingPending) {
          const uid = String(p.userId || "");
          if (uid && incomingByUid.has(uid) && incomingByUid.get(uid) === Number(p.total)) {
            ackIds.push(uid);
          }
        }
      }
      const pendingDonorUpdates =
        ackIds.length > 0
          ? await KalssStore.ackPendingDonorSync(apiKey, ackIds)
          : existingPending;

      const pendingIds = new Set(pendingDonorUpdates.map((p) => String(p.userId)));
      const pendingNames = new Set(
        pendingDonorUpdates.map((p) => String(p.username || "").toLowerCase())
      );
      const filteredIncomingDonors = Array.isArray(body.donors)
        ? body.donors.filter(
            (d: { userId?: string; username?: string }) =>
              !pendingIds.has(String(d.userId || "")) &&
              !pendingNames.has(String(d.username || "").toLowerCase())
          )
        : null;
      const nextDonors = filteredIncomingDonors
        ? await KalssStore.upsertSyncedDonors(apiKey, filteredIncomingDonors)
        : current.donors;
      return NextResponse.json({
        ok: true,
        config: nextConfig,
        donors: nextDonors,
        pendingDonorUpdates,
      });
    }

    return NextResponse.json({ ok: false, error: "unknown_action" }, { status: 400 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "server_error";
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
