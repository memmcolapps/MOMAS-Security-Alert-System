import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { LEVEL_STYLES } from "../../lib/alarm-levels";
import { previewGeofence } from "../../lib/api";
import { polygonSelfIntersects } from "../../lib/fence-placement";
import { LEVEL_RANK, expandRule, isPlaced, useSettled, zonePayload } from "./zone-model";

/**
 * Who the zone being edited watches, and the server's verdict on each of them
 * (inside, outside, not reporting) as the zone and its rules change.
 */
export function useZonePreview({ editing, zone, rules, drawing, orgId, focusKey, positions, index }) {
  // Everyone the rules being edited watch.
  const highlighted = useMemo(() => {
    const keys = new Set();
    if (!editing) return keys;
    for (const rule of rules) {
      for (const target of rule.targets) {
        for (const key of index.members.get(`${target.target_type}:${target.target_id}`) || []) keys.add(key);
      }
    }
    return keys;
  }, [editing, rules, index]);

  const placed = isPlaced(zone);
  const crossed = zone.shape_type === "polygon" && zone.points.length >= 4 && polygonSelfIntersects(zone.points);
  const expanded = useMemo(() => rules.flatMap(expandRule), [rules]);

  const previewInput = useSettled(
    editing && placed && !crossed && !drawing && expanded.length && orgId
      ? JSON.stringify({ organization_id: Number(orgId), ...zonePayload(zone), rules: expanded.map((item) => item.payload) })
      : null,
    300,
  );
  const previewQuery = useQuery({
    queryKey: ["geofence-preview", previewInput],
    queryFn: () => previewGeofence(JSON.parse(previewInput)),
    enabled: Boolean(previewInput),
    staleTime: 5_000,
    placeholderData: (previous) => previous,
  });
  // The server answers per stored rule; each card shows the union of its own,
  // one entry per radio even when a radio is picked and also in a chosen unit.
  const previewFor = previewInput;
  const verdictByKey = useMemo(() => {
    const map = new Map();
    const answers = previewQuery.data?.rules;
    if (!answers) return map;
    const sent = previewFor ? JSON.parse(previewFor).rules : [];
    const cardOf = new Map(expanded.map((item) => [JSON.stringify(item.payload), item]));
    sent.forEach((payload, i) => {
      const item = cardOf.get(JSON.stringify(payload));
      if (!item || !answers[i]) return;
      const entry = map.get(item.cardKey) || { members: new Map(), freshBreach: new Set() };
      for (const member of answers[i].members) {
        const key = `${member.asset_type}:${member.asset_id}`;
        const known = entry.members.get(key);
        // A radio past several steps is shown at the loudest one it is past.
        const louder = member.state === "breach" && (known?.state !== "breach" || LEVEL_RANK[item.level] > LEVEL_RANK[known.level]);
        if (!known || louder) entry.members.set(key, member.state === "breach" ? { ...member, level: item.level } : member);
        if (item.fresh && member.state === "breach") entry.freshBreach.add(key);
      }
      map.set(item.cardKey, entry);
    });
    for (const [key, entry] of map) {
      const members = [...entry.members.values()];
      map.set(key, {
        members,
        freshBreach: entry.freshBreach.size,
        summary: {
          total: members.length,
          ok: members.filter((m) => m.state === "ok").length,
          breach: members.filter((m) => m.state === "breach").length,
          unknown: members.filter((m) => m.state === "unknown").length,
        },
      });
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewQuery.data]);

  const focusRule = rules.find((rule) => rule.key === focusKey) || rules[0] || null;

  // Coloured dots: the server's verdict for the focused rule, else just "watched".
  const members = useMemo(() => {
    const map = new Map();
    if (!editing) return map;
    const verdict = focusRule ? verdictByKey.get(focusRule.key) : null;
    if (verdict && placed) {
      for (const member of verdict.members) {
        const breachWord = focusRule.trigger === "exit" ? "outside" : "too close";
        const okWord = focusRule.trigger === "exit" ? "inside" : "clear";
        map.set(`${member.asset_type}:${member.asset_id}`, {
          ...member,
          label:
            member.state === "breach"
              ? `${breachWord} · ${LEVEL_STYLES[member.level]?.label || "alarm"}`
              : member.state === "ok" ? okWord : "not reporting",
        });
      }
      return map;
    }
    for (const key of highlighted) {
      const position = positions.get(key);
      if (position) map.set(key, { ...position, name: index.names.get(key) || key, state: "pending", label: "watched" });
    }
    return map;
  }, [editing, focusRule, verdictByKey, placed, highlighted, positions, index]);

  // Only new or changed rules are affected by "don't alarm": the rest keep
  // their state, and anyone in breach on them has already alarmed.
  const breachTotal = [...verdictByKey.values()].reduce((sum, verdict) => sum + verdict.freshBreach, 0);

  return { highlighted, placed, crossed, expanded, previewQuery, verdictByKey, focusRule, members, breachTotal };
}
