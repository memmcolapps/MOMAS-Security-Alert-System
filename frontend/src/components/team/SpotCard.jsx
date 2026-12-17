import { useQuery } from "@tanstack/react-query";
import { Bookmark, Check, Copy, EyeOff, Hexagon, Link2, Navigation, Pencil, Send, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { whereIs } from "../../lib/api";
import { COORD_FORMATS, copyText, directionsUrl, formatCoords, spotLink } from "../../lib/coords";
import { formatArea } from "../../lib/fence-placement";
import { formatDistance } from "../../lib/geo";
import { timeAgo } from "../../lib/format";
import { LIVE_STALE_MS, useTeam, useTeammates } from "../../lib/team-session";
import { usePersistentChoice } from "../../lib/use-persistent";
import { Button, SegmentedControl, SectionLabel, useConfirm } from "../ui";
import { AudiencePicker, audiencePayload, audienceReady } from "./AudiencePicker";
import { PERSON_COLOUR, PLACE_COLOURS, placeColour, visibilityLabel } from "./team-format";

/** "In Wuse, FCT" or "1.4 km from Kubwa, FCT", from the server's list of towns. */
function useNearest(lat, lon) {
  const key = [Number(lat).toFixed(3), Number(lon).toFixed(3)];
  const query = useQuery({
    queryKey: ["where", ...key],
    queryFn: () => whereIs(key[0], key[1]),
    staleTime: Infinity,
    enabled: Number.isFinite(Number(lat)) && Number.isFinite(Number(lon)),
  });
  const place = query.data?.place;
  if (!place) return null;
  const region = place.state ? `, ${place.state}` : "";
  return place.distance_km < 1 ? `In ${place.name}${region}` : `${formatDistance(place.distance_km * 1000)} from ${place.name}${region}`;
}

/** A round button with a word under it, like the row in a maps app. One per card is filled. */
function Action({ icon: Icon, label, primary = false, href, onClick, disabled }) {
  const circle = `flex h-10 w-10 items-center justify-center rounded-full transition duration-150 group-active:scale-95 ${
    primary ? "bg-ops-red text-black group-hover:opacity-90" : "bg-white/[0.08] text-neutral-100 group-hover:bg-white/[0.14]"
  }`;
  const body = (
    <>
      <span className={circle}>
        <Icon size={17} />
      </span>
      <span className="text-[10px] font-semibold text-neutral-300">{label}</span>
    </>
  );
  const className = "group flex min-w-[56px] flex-1 flex-col items-center gap-1.5 rounded-lg py-1 disabled:opacity-40";
  if (href) {
    return (
      <a href={href} target="_blank" rel="noreferrer" className={className}>
        {body}
      </a>
    );
  }
  return (
    <button type="button" className={className} onClick={onClick} disabled={disabled}>
      {body}
    </button>
  );
}

function useFlash() {
  const [flash, setFlash] = useState(null);
  useEffect(() => {
    if (!flash) return undefined;
    const timer = window.setTimeout(() => setFlash(null), 1600);
    return () => window.clearTimeout(timer);
  }, [flash]);
  return [flash, setFlash];
}

/**
 * The card for a spot on the map: a pin you just dropped or an area you drew,
 * a saved place, or a place or live location a teammate shared.
 *
 * `spot` is { type: "draft" | "place" | "share", kind: "point" | "area",
 * lat, lon, ring?, area_m2?, place?, share? }.
 */
export function SpotCard({ spot, onClose, onSaved, onZone, canZone = false, platform = false, user }) {
  const team = useTeam();
  const confirm = useConfirm();
  const [view, setView] = useState("main");
  const [format, setFormat] = usePersistentChoice("momas_coord_format", "decimal", COORD_FORMATS);
  const [flash, setFlash] = useFlash();
  const [error, setError] = useState("");
  const nearest = useNearest(spot.lat, spot.lon);
  const coords = formatCoords(spot.lat, spot.lon, format);
  const place = spot.place;
  const share = spot.share;

  // A different spot starts on its main view again.
  const identity = `${spot.type}:${place?.id || share?.id || `${spot.lat},${spot.lon}`}`;
  useEffect(() => {
    setView("main");
    setError("");
  }, [identity]);

  const canEdit = Boolean(
    place && (Number(place.created_by) === Number(user?.id) || (place.visibility !== "private" && user?.canManage)),
  );

  async function copy(text, what) {
    if (await copyText(text)) setFlash(what);
    else setError("Couldn't copy. Select the text and copy it yourself.");
  }

  const link = spotLink({ lat: spot.lat, lon: spot.lon, placeId: place && place.visibility !== "private" ? place.id : null });

  // ── Header ────────────────────────────────────────────────────────────────
  let title = "Dropped pin";
  let subtitle = nearest;
  let dot = PLACE_COLOURS.red;
  if (spot.type === "draft" && spot.kind === "area") title = "New area";
  if (place) {
    title = place.name;
    dot = placeColour(place.colour);
    subtitle = [visibilityLabel(place.visibility, { platform }), place.created_by_name && Number(place.created_by) !== Number(user?.id) ? `marked by ${place.created_by_name}` : null]
      .filter(Boolean)
      .join(" · ");
  }
  let liveLine = null;
  if (share) {
    const live = share.kind === "live";
    dot = live ? PERSON_COLOUR : PLACE_COLOURS.red;
    title = live ? `${share.sender_name}'s live location` : share.label ? share.label : `Location from ${share.sender_name}`;
    subtitle = live ? nearest : `From ${share.sender_name} · ${timeAgo(share.created_at, { now: team.now, seconds: false })}`;
    if (live) {
      const age = team.now - new Date(share.position_at).getTime();
      const accuracy = Number(share.accuracy_m);
      liveLine =
        age > LIVE_STALE_MS ? (
          <span className="text-ops-amber-200">Last seen {timeAgo(share.position_at, { now: team.now })}. Their phone may be locked.</span>
        ) : (
          <span>
            Updated {timeAgo(share.position_at, { now: Math.max(team.now, Date.now()) })}
            {Number.isFinite(accuracy) && accuracy > 0 ? ` · within ${formatDistance(accuracy)}` : ""}
          </span>
        );
    }
  }

  return (
    <section
      aria-label={title}
      className="pointer-events-auto flex max-h-[calc(100dvh-var(--ops-chrome)-1.5rem)] w-full flex-col overflow-hidden rounded-2xl border border-white/10 bg-neutral-950/95 shadow-2xl backdrop-blur sm:w-[360px]"
    >
      <header className="flex items-start gap-3 px-4 pb-1 pt-3.5">
        <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: dot }} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-bold text-neutral-100">{title}</h2>
          {subtitle ? <p className="mt-0.5 truncate text-[11px] text-neutral-500">{subtitle}</p> : null}
        </div>
        <Button variant="ghost" size="sm" square aria-label="Close" onClick={onClose}>
          <X size={16} />
        </Button>
      </header>

      <div className="min-h-0 overflow-y-auto">
        {view === "main" ? (
          <div className="flex flex-col gap-3 px-4 pb-4 pt-2">
            <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => copy(coords, "coords")}
                  className="min-w-0 flex-1 text-left font-mono text-[15px] font-semibold tabular-nums text-neutral-100 hover:text-white"
                  title="Copy coordinates"
                >
                  {coords}
                </button>
                <Button variant="outline" size="sm" onClick={() => copy(coords, "coords")} aria-label="Copy coordinates">
                  {flash === "coords" ? <Check size={13} className="text-ops-green" /> : <Copy size={13} />}
                  {flash === "coords" ? "Copied" : "Copy"}
                </Button>
              </div>
              <div className="mt-2 flex items-center justify-between gap-2">
                <SegmentedControl
                  label="Coordinate format"
                  options={[
                    { value: "decimal", label: "Decimal" },
                    { value: "dms", label: "Degrees" },
                  ]}
                  value={format}
                  onChange={setFormat}
                />
                {spot.kind === "area" && spot.area_m2 ? (
                  <span className="text-[11px] tabular-nums text-neutral-400">{formatArea(spot.area_m2)} · centre point</span>
                ) : null}
              </div>
            </div>

            {liveLine ? <p className="text-[11px] text-neutral-400">{liveLine}</p> : null}
            {place?.note || share?.note ? (
              <p className="whitespace-pre-line text-[12px] leading-relaxed text-neutral-300">{place?.note || share?.note}</p>
            ) : null}

            <div className="flex items-start justify-between gap-1">
              {spot.type === "draft" ? (
                <>
                  <Action icon={Bookmark} label="Save" primary onClick={() => setView("save")} />
                  <Action icon={Send} label="Share" onClick={() => setView("share")} />
                  <Action icon={Navigation} label="Directions" href={directionsUrl(spot)} />
                  <Action icon={Link2} label={flash === "link" ? "Copied" : "Copy link"} onClick={() => copy(link, "link")} />
                </>
              ) : null}
              {spot.type === "place" ? (
                <>
                  <Action icon={Send} label="Share" primary onClick={() => setView("share")} />
                  <Action icon={Navigation} label="Directions" href={directionsUrl(spot)} />
                  <Action icon={Link2} label={flash === "link" ? "Copied" : "Copy link"} onClick={() => copy(link, "link")} />
                  {canEdit ? <Action icon={Pencil} label="Edit" onClick={() => setView("save")} /> : null}
                </>
              ) : null}
              {spot.type === "share" ? (
                <>
                  <Action icon={Navigation} label="Directions" primary href={directionsUrl(spot)} />
                  {share.kind === "spot" ? <Action icon={Bookmark} label="Save" onClick={() => setView("save")} /> : null}
                  <Action icon={Link2} label={flash === "link" ? "Copied" : "Copy link"} onClick={() => copy(link, "link")} />
                  <Action
                    icon={EyeOff}
                    label={share.kind === "live" ? "Hide" : "Dismiss"}
                    onClick={() => {
                      team.dismissShare(share.id).catch((failure) => setError(failure.message));
                      onClose();
                    }}
                  />
                </>
              ) : null}
            </div>

            {(canZone && spot.type !== "share") || canEdit ? (
              <div className="flex items-center justify-between gap-2 border-t border-white/5 pt-2.5">
                {canZone && spot.type !== "share" ? (
                  <Button variant="ghost" size="sm" onClick={() => onZone(spot)}>
                    <Hexagon size={13} /> Turn into a zone
                  </Button>
                ) : (
                  <span />
                )}
                {canEdit ? (
                  <Button
                    variant="ghost"
                    tone="red"
                    size="sm"
                    onClick={async () => {
                      const ok = await confirm({
                        title: `Delete ${place.name}?`,
                        message: place.visibility === "private" ? "This can't be undone." : "It goes for everyone who can see it. This can't be undone.",
                        confirmLabel: "Delete",
                      });
                      if (!ok) return;
                      onClose();
                      team.removePlace(place.id).catch((failure) => setError(failure.message));
                    }}
                  >
                    <Trash2 size={13} /> Delete
                  </Button>
                ) : null}
              </div>
            ) : null}
            {error ? <p className="text-[11px] text-ops-red-300">{error}</p> : null}
          </div>
        ) : null}

        {view === "save" ? (
          <PlaceForm
            spot={spot}
            suggestedName={share?.label || (nearest ? nearest.replace(/^In /, "") : "")}
            platform={platform}
            onCancel={() => setView("main")}
            onSaved={(saved) => {
              setView("main");
              onSaved?.(saved);
            }}
          />
        ) : null}

        {view === "share" ? (
          <ShareForm
            spot={spot}
            onCancel={() => setView("main")}
            onSent={() => {
              setView("main");
              setFlash("sent");
            }}
          />
        ) : null}
        {flash === "sent" && view === "main" ? (
          <p role="status" className="px-4 pb-3 text-[11px] font-semibold text-ops-green">
            Sent. They'll see it on their map.
          </p>
        ) : null}
      </div>
    </section>
  );
}

function PlaceForm({ spot, suggestedName, platform, onCancel, onSaved }) {
  const team = useTeam();
  const editing = spot.type === "place" ? spot.place : null;
  const [name, setName] = useState(editing?.name || "");
  const [note, setNote] = useState(editing?.note || spot.share?.note || "");
  const [colour, setColour] = useState(editing?.colour || "red");
  const [visibility, setVisibility] = useState(editing?.visibility || "org");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const teammates = useTeammates();
  const hasTeam = Boolean(teammates.data?.team) || visibility === "team";

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const fields = { name: name.trim() || suggestedName || "Marked place", note, colour, visibility };
      const saved = editing
        ? await team.savePlace({ id: editing.id, ...fields })
        : await team.savePlace({
            ...fields,
            kind: spot.kind,
            ...(spot.kind === "area" ? { geometry: spot.ring } : { lat: spot.lat, lon: spot.lon }),
          });
      onSaved(saved);
    } catch (failure) {
      setError(failure.message);
      setSaving(false);
    }
  }

  const visibilityOptions = [
    { value: "private", label: "Just me" },
    ...(hasTeam ? [{ value: "team", label: "My team" }] : []),
    { value: "org", label: platform ? "All staff" : "Whole org" },
  ];

  return (
    <form onSubmit={save} className="flex flex-col gap-3 px-4 pb-4 pt-2">
      <label className="flex flex-col gap-1.5">
        <SectionLabel>Name</SectionLabel>
        <input
          autoFocus
          className="field-input"
          maxLength={80}
          placeholder={suggestedName || "e.g. North gate"}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <SectionLabel>Note (optional)</SectionLabel>
        <textarea className="field-input min-h-[60px] resize-y" maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} />
      </label>
      <div className="flex flex-col gap-1.5">
        <SectionLabel>Colour</SectionLabel>
        <div className="flex gap-2">
          {Object.entries(PLACE_COLOURS).map(([key, hex]) => (
            <button
              key={key}
              type="button"
              aria-label={key}
              aria-pressed={colour === key}
              onClick={() => setColour(key)}
              className={`h-7 w-7 rounded-full transition ${colour === key ? "ring-2 ring-white ring-offset-2 ring-offset-neutral-950" : "opacity-70 hover:opacity-100"}`}
              style={{ background: hex }}
            />
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <SectionLabel>Who can see it</SectionLabel>
        <SegmentedControl label="Who can see it" className="w-full [&>button]:flex-1" options={visibilityOptions} value={visibility} onChange={setVisibility} />
      </div>
      {error ? <p className="text-[11px] text-ops-red-300">{error}</p> : null}
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving}>
          {saving ? "Saving…" : editing ? "Save changes" : "Save place"}
        </Button>
      </div>
    </form>
  );
}

function ShareForm({ spot, onCancel, onSent }) {
  const team = useTeam();
  const [audience, setAudience] = useState({ audience: "team", people: [] });
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  async function send(event) {
    event.preventDefault();
    setSending(true);
    setError("");
    try {
      await team.sendSpot({
        ...audiencePayload(audience),
        note,
        label: spot.place?.name || null,
        place_id: spot.place?.id || null,
        ...(spot.kind === "area" && spot.ring ? { geometry: spot.ring } : { lat: spot.lat, lon: spot.lon }),
      });
      onSent();
    } catch (failure) {
      setError(failure.message);
      setSending(false);
    }
  }

  return (
    <form onSubmit={send} className="flex flex-col gap-3 px-4 pb-4 pt-2">
      <AudiencePicker value={audience} onChange={setAudience} />
      <label className="flex flex-col gap-1.5">
        <SectionLabel>Note (optional)</SectionLabel>
        <input className="field-input" maxLength={500} placeholder="e.g. Meet here at 3 pm" value={note} onChange={(event) => setNote(event.target.value)} />
      </label>
      {error ? <p className="text-[11px] text-ops-red-300">{error}</p> : null}
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={sending || !audienceReady(audience)}>
          {sending ? "Sending…" : "Send"}
        </Button>
      </div>
    </form>
  );
}
