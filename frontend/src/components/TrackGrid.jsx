import { Columns2, History, LocateFixed, Map as MapIcon, Maximize2, Minimize2, Plus, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { deviceTypeGlyph } from "../lib/domain";
import { useSecondClock } from "../lib/frame-ticker";
import { formatDuration } from "../lib/format";
import { compassPoint } from "../lib/geo";
import { TILE_GAP, TILE_SIZES, capacity, gridFor } from "../lib/track-grid";
import { useIsNarrow } from "../lib/use-is-narrow";
import { TrackMap } from "./TrackMap";
import { Button } from "./ui";

const STATUS_TEXT = {
  sos: "SOS",
  moving: "Moving",
  online: "Not moving",
  nofix: "No new fix · may be indoors",
  offline: "Offline · last known position",
};

// What the operator needs about one tracked radio, in one line: what it is
// doing, how fast and which way, and how old the position is.
function RadioSummary({ state, now, compact = false }) {
  if (!state) return <span className="text-neutral-500">No position reported</span>;
  const ageSec = state.seenMs ? Math.max(0, Math.round((now - state.seenMs) / 1000)) : null;
  const warn = state.status === "nofix" || state.status === "offline";
  return (
    <>
      <span className={state.status === "sos" ? "font-bold text-ops-red" : warn ? "text-ops-amber-300" : "text-neutral-300"}>
        {STATUS_TEXT[state.status] || "—"}
      </span>
      {state.moving ? (
        <span className="tabular-nums text-neutral-100">
          {Number.isFinite(state.speedMs) ? `${Math.round(state.speedMs * 3.6)} km/h` : "—"}
          {compassPoint(state.bearing, { points: 8 }) ? ` · ${compassPoint(state.bearing, { points: 8 })}` : ""}
          {state.estimated ? <span className="text-ops-amber-300"> · estimated</span> : null}
        </span>
      ) : null}
      <span className="tabular-nums text-neutral-500">
        fix {ageSec == null ? "—" : `${formatDuration(ageSec)} ago`}
        {!compact && state.behindSec ? ` · ~${state.behindSec}s behind` : ""}
      </span>
    </>
  );
}

// `large` gives a bigger tap target when the tiles are stacked on a phone.
function IconButton({ title, onClick, children, large = false }) {
  return (
    <Button variant="ghost" size={large ? "md" : "xs"} square title={title} aria-label={title} onClick={onClick}>
      {children}
    </Button>
  );
}

function Segmented({ value, options, onChange }) {
  return (
    <div className="inline-flex rounded-md bg-white/[0.06] p-0.5">
      {options.map(([key, label, icon]) => (
        <button
          key={key}
          onClick={() => onChange(key)}
          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-bold transition-colors ${
            value === key ? "bg-white/15 text-neutral-50 shadow-sm" : "text-neutral-400 hover:text-neutral-100"
          }`}
        >
          {icon}
          {label}
        </button>
      ))}
    </div>
  );
}

// On a phone each tile is a full-width row of this height, and the list scrolls.
const STACK_TILE_HEIGHT = "max(240px, 42svh)";

function TrackTile({
  radio,
  stacked = false,
  radioTracks,
  trails,
  maximised,
  hidden,
  onMaximise,
  onStop,
  onPause,
  onResume,
  onReplay,
  onDragStart,
  onDrop,
}) {
  const [state, setState] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const now = useSecondClock();
  const reportState = useCallback((_uid, next) => setState(next), []);
  const radios = useMemo(() => [radio], [radio]);
  const sos = state?.status === "sos";
  const dim = state?.status === "nofix" || state?.status === "offline";

  return (
    <section
      onDragOver={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        onDrop();
      }}
      // Filling the screen lifts the tile out of its cell to cover the whole
      // grid; it needs "absolute" alone, since "relative" would win and keep
      // it in its cell. In the phone list the other tiles drop out instead,
      // since "absolute" would cover the top of the list, not what is in view.
      className={`${
        stacked ? `relative ${maximised ? "min-h-0 flex-1" : "shrink-0"}` : maximised ? "absolute inset-0 z-10" : "relative"
      } flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border-2 bg-black shadow-lg shadow-black/40 ${
        sos ? "animate-pulse border-ops-red" : dim ? "border-ops-amber/60" : ""
      } ${hidden ? (stacked ? "hidden" : "invisible") : ""} ${dragOver ? "ring-2 ring-white/60" : ""}`}
      style={{ ...(sos || dim ? {} : { borderColor: radio.colour }), ...(stacked && !maximised ? { height: STACK_TILE_HEIGHT } : {}) }}
    >
      <header
        // Dragging and double-clicking don't work by touch, so on a phone the
        // radio's name is the button that fills the screen.
        draggable={!stacked}
        onDragStart={stacked ? undefined : onDragStart}
        onDoubleClick={stacked ? undefined : onMaximise}
        title={stacked ? undefined : "Drag to move this tile · double-click to fill the screen"}
        className={`flex items-center gap-x-3 gap-y-0.5 bg-neutral-950/90 px-2 py-1 text-[11px] text-neutral-200 ${
          stacked ? "flex-wrap" : "cursor-grab active:cursor-grabbing"
        }`}
      >
        <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: radio.colour }} />
        {stacked ? (
          <button onClick={onMaximise} className="min-w-0 flex-1 truncate py-1 text-left font-bold active:text-neutral-400">
            {radio.label}
          </button>
        ) : (
          <span className="min-w-0 shrink truncate font-bold">{radio.label}</span>
        )}
        <span
          className={`flex min-w-0 flex-wrap items-center gap-x-2 overflow-hidden whitespace-nowrap ${
            stacked ? "order-last basis-full pb-0.5 pl-[1.375rem] text-[10px]" : "flex-1"
          }`}
        >
          <RadioSummary state={state} now={now} compact={!maximised} />
        </span>
        <span className="flex shrink-0 items-center">
          {radio.paused ? (
            <Button
              tone="green"
              size="xs"
              className="mr-1"
              onClick={onResume}
            >
              <LocateFixed size={11} /> Re-centre
            </Button>
          ) : null}
          <IconButton title="Replay where this radio has been" onClick={onReplay} large={stacked}>
            <History size={stacked ? 16 : 13} />
          </IconButton>
          <IconButton title={maximised ? "Back to all tiles (Esc)" : "Fill the screen"} onClick={onMaximise} large={stacked}>
            {maximised ? <Minimize2 size={stacked ? 16 : 13} /> : <Maximize2 size={stacked ? 16 : 13} />}
          </IconButton>
          <IconButton title="Stop tracking this radio" onClick={onStop} large={stacked}>
            <X size={stacked ? 16 : 13} />
          </IconButton>
        </span>
      </header>
      <div className={`relative min-h-0 flex-1 ${dim ? "opacity-60" : ""}`}>
        <TrackMap
          radios={radios}
          radioTracks={radioTracks}
          trails={trails}
          paused={radio.paused}
          onPause={onPause}
          onState={reportState}
          recentreKey={radio.recentreKey}
          hidden={hidden}
        />
      </div>
    </section>
  );
}

// An empty cell: find another radio to track without going back to the list.
function AddTile({ devices, trackedIds, onTrack, stacked = false, addRadio = false }) {
  const [query, setQuery] = useState("");
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    return devices
      .filter((device) => device.active !== false && !trackedIds.has(String(device.device_id)))
      .filter((device) => `${device.name || ""} ${device.device_id} ${device.operator || ""}`.toLowerCase().includes(needle))
      .slice(0, 6);
  }, [devices, trackedIds, query]);

  return (
    <section
      className={`flex min-h-0 min-w-0 flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-white/10 p-4 text-[11px] text-neutral-500 ${
        stacked ? "shrink-0" : ""
      }`}
    >
      <Plus size={18} />
      <span className="font-bold text-neutral-400">Add a radio</span>
      <label className="flex w-full max-w-[240px] items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2 py-1">
        <Search size={11} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Name or ID"
          // 16px keeps iOS from zooming the page when the field is tapped.
          className={`w-full bg-transparent text-neutral-200 outline-none placeholder:text-neutral-600 ${stacked ? "py-1 text-base" : ""}`}
        />
      </label>
      {matches.length ? (
        <ul className="w-full max-w-[240px] overflow-y-auto">
          {matches.map((device) => (
            <li key={device.device_id}>
              <button
                onClick={() => {
                  setQuery("");
                  onTrack(String(device.device_id));
                }}
                className={`w-full truncate rounded px-2 text-left text-neutral-200 hover:bg-white/10 active:bg-white/15 ${stacked ? "py-2 text-[13px]" : "py-1"}`}
              >
                {device.name || device.device_id}
              </button>
            </li>
          ))}
        </ul>
      ) : query.trim() ? (
        <span>No radios match.</span>
      ) : stacked ? null : (
        <span>{addRadio ? "or use Add radio above" : "or pick one from the radio list"}</span>
      )}
    </section>
  );
}

// Every tracked radio on one map, with a list that matches colours to names.
function TogetherView({ radios, radioTracks, trails, onStop, stacked = false }) {
  const [states, setStates] = useState({});
  const [paused, setPaused] = useState(false);
  const [recentreKey, setRecentreKey] = useState(0);
  const now = useSecondClock();
  const reportState = useCallback((uid, next) => setStates((current) => ({ ...current, [uid]: next })), []);

  return (
    <section className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-white/10 bg-black">
      <TrackMap
        radios={radios}
        radioTracks={radioTracks}
        trails={trails}
        paused={paused}
        onPause={() => setPaused(true)}
        onState={reportState}
        recentreKey={recentreKey}
      />
      <ul className={`glass-panel scrollbar-thin absolute left-2 top-2 z-[500] ${stacked ? "max-h-[38%]" : "max-h-[calc(100%-1rem)]"} w-[min(320px,calc(100%-1rem))] overflow-y-auto rounded-md py-1 text-[11px]`}>
        {radios.map((radio) => (
          <li key={radio.uid} className="flex items-center gap-2 px-2 py-1">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: radio.colour }} />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-bold text-neutral-100">{radio.label}</span>
              <span className="flex flex-wrap gap-x-2 text-[10px]">
                <RadioSummary state={states[radio.uid]} now={now} compact />
              </span>
            </span>
            <IconButton title="Stop tracking this radio" onClick={() => onStop(radio.uid)}>
              <X size={12} />
            </IconButton>
          </li>
        ))}
      </ul>
      {paused ? (
        <button
          onClick={() => {
            setPaused(false);
            setRecentreKey((key) => key + 1);
          }}
          className="absolute bottom-3 left-1/2 z-[500] inline-flex -translate-x-1/2 items-center gap-1 rounded-md bg-ops-green px-3 py-1 text-[11px] font-bold text-black shadow-lg hover:brightness-110"
        >
          <LocateFixed size={12} /> Show all radios
        </button>
      ) : null}
    </section>
  );
}

/**
 * Several tracked radios at once. The screen splits into as many tiles as fit
 * at the chosen tile size - there is no other limit - and each tile follows
 * its own radio. Or, when the radios are close together, one map shows them
 * all. Closing a tile lets the others grow; nothing reorders on its own.
 */
export function TrackGrid({
  style,
  avoidKey,
  tracked,
  sosRadioIds,
  devices,
  deviceRegistry,
  locations,
  radioTracks,
  trails,
  view,
  onView,
  tileSize,
  onTileSize,
  onCapacity,
  notice,
  onTrack,
  onStop,
  onStopAll,
  onPause,
  onResume,
  onReplay,
  onReorder,
  onBringForward,
  // The radio list, shown as a popover from "Add radio" while the tiles have
  // the screen. Without it the bar has no Add button (the side list is up).
  addRadio = null,
}) {
  const areaRef = useRef(null);
  const [addOpen, setAddOpen] = useState(false);
  const addRef = useRef(null);
  // Clicking anywhere else, or Esc, puts the list away. Picking a radio does
  // not, so several can be added in a row.
  useEffect(() => {
    if (!addOpen) return undefined;
    const outside = (event) => {
      if (!addRef.current?.contains(event.target)) setAddOpen(false);
    };
    const escape = (event) => event.key === "Escape" && setAddOpen(false);
    window.document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    return () => {
      window.document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape);
    };
  }, [addOpen]);
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [maximised, setMaximised] = useState(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const dragRef = useRef(null);
  // A phone has room for one tile across, so the tiles stack and scroll and
  // every tracked radio gets one: no tile sizes, nothing "not shown".
  const stacked = useIsNarrow();

  // Alarm banners from elsewhere on the page sit over the top of the grid,
  // exactly when its bar matters most ("+2 not shown", who took whose tile).
  // The grid starts below the lowest of them, and follows them as they wrap,
  // grow or go.
  const wrapperRef = useRef(null);
  const [padTop, setPadTop] = useState(0);
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return undefined;
    const measure = () => {
      const top = wrapper.getBoundingClientRect().top;
      let lowest = top;
      for (const node of document.querySelectorAll("[data-grid-avoid]")) {
        const rect = node.getBoundingClientRect();
        if (rect.height) lowest = Math.max(lowest, rect.bottom + TILE_GAP);
      }
      setPadTop(Math.round(lowest - top));
    };
    measure();
    // The banners render in the same commit as avoidKey changes, but a frame
    // later is when their final size is known.
    const frame = window.requestAnimationFrame(measure);
    const observer = new window.ResizeObserver(measure);
    document.querySelectorAll("[data-grid-avoid]").forEach((node) => observer.observe(node));
    window.addEventListener("resize", measure);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [avoidKey]);

  useEffect(() => {
    const node = areaRef.current;
    if (!node) return undefined;
    const measure = () => setArea({ width: node.clientWidth, height: node.clientHeight });
    measure();
    const observer = new window.ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [view]);

  const grid = useMemo(() => gridFor(tracked.length, area.width, area.height, tileSize), [tracked.length, area, tileSize]);
  useEffect(() => {
    if (stacked) onCapacity?.(Infinity);
    else if (area.width) onCapacity?.(grid.max);
  }, [stacked, grid.max, area.width, onCapacity]);

  useEffect(() => {
    if (!maximised) return undefined;
    const close = (event) => event.key === "Escape" && setMaximised(null);
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [maximised]);
  useEffect(() => {
    if (maximised && !tracked.some((item) => item.deviceId === maximised)) setMaximised(null);
  }, [tracked, maximised]);
  // A new SOS on any other tile ends "fill the screen", so it is never hidden
  // behind the enlarged one.
  const seenSosRef = useRef(sosRadioIds);
  useEffect(() => {
    const fresh = [...sosRadioIds].some((uid) => !seenSosRef.current.has(uid) && uid !== maximised);
    seenSosRef.current = sosRadioIds;
    if (fresh) setMaximised(null);
  }, [sosRadioIds, maximised]);

  // What each tile needs about its radio, rebuilt only when it changes so a
  // tile's map is not handed a "new" radio on every render.
  const radioCache = useRef(new Map());
  const radios = useMemo(() => {
    const next = tracked.map((item) => {
      const row = deviceRegistry.get(item.deviceId);
      const location = locations.get(item.deviceId);
      const radio = {
        uid: item.deviceId,
        colour: item.colour,
        paused: item.paused,
        recentreKey: item.recentreKey || 0,
        label: row?.name || `Radio ${item.deviceId}`,
        glyph: deviceTypeGlyph(row?.device_type),
        sos: location?.processStatus === 1 || sosRadioIds.has(item.deviceId),
        online: Boolean(row?.pocstars_online) || location?.processStatus === 1,
        location,
      };
      const cached = radioCache.current.get(item.deviceId);
      const same =
        cached && ["colour", "paused", "recentreKey", "label", "glyph", "sos", "online", "location"].every((key) => cached[key] === radio[key]);
      return same ? cached : radio;
    });
    radioCache.current = new Map(next.map((radio) => [radio.uid, radio]));
    return next;
  }, [tracked, deviceRegistry, locations, sosRadioIds]);

  // When not every radio fits - say an alarm banner has just squeezed the grid
  // - radios in SOS keep their tiles first; the rest fill up in their order.
  const { shown, notShown } = useMemo(() => {
    if (view !== "split" || stacked || radios.length <= grid.shown) return { shown: radios, notShown: [] };
    const keep = new Set(radios.filter((radio) => radio.sos).slice(0, grid.shown).map((radio) => radio.uid));
    for (const radio of radios) {
      if (keep.size >= grid.shown) break;
      keep.add(radio.uid);
    }
    return { shown: radios.filter((radio) => keep.has(radio.uid)), notShown: radios.filter((radio) => !keep.has(radio.uid)) };
  }, [radios, grid.shown, view, stacked]);
  // SOS radios waiting for a tile come first in the list.
  const overflowList = useMemo(() => [...notShown.filter((radio) => radio.sos), ...notShown.filter((radio) => !radio.sos)], [notShown]);
  const waitingSos = overflowList.filter((radio) => radio.sos).length;
  const trackedIds = useMemo(() => new Set(tracked.map((item) => item.deviceId)), [tracked]);
  const emptyCells = view === "split" && !stacked ? grid.cols * grid.rows - shown.length : 0;

  return (
    <>
      {/* The main map stays mounted underneath, so going back to one radio is
        instant; this hides it while the tiles are up. */}
      <div className="absolute inset-x-0 bottom-0 top-[var(--ops-chrome)] z-[899] bg-ops-bg" />
      <div ref={wrapperRef} style={{ ...style, paddingTop: padTop }} className="absolute z-[900] flex flex-col gap-2 transition-[padding] duration-200">
        {/* Above the tiles: each tile's map stacks its layers up to z 1000,
            and the bar's menus ("Add radio", "+2 not shown") open over them. */}
        <div className="glass-panel relative z-[1100] flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-3 py-1.5 text-[11px] text-neutral-300">
          <span className="font-bold text-neutral-100">{stacked ? `Tracking ${tracked.length}` : `Tracking ${tracked.length} radios`}</span>
          {addRadio && !stacked ? (
            <span ref={addRef} className="relative">
              <button
                type="button"
                onClick={() => setAddOpen((open) => !open)}
                aria-expanded={addOpen}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[10px] font-bold transition active:scale-[0.98] ${
                  addOpen ? "bg-white/[0.18] text-neutral-100" : "bg-ops-red text-black hover:opacity-90"
                }`}
              >
                <Plus size={12} strokeWidth={2.5} /> Add radio
              </button>
              {addOpen ? <div className="absolute left-0 top-full z-30 mt-1.5">{addRadio}</div> : null}
            </span>
          ) : null}
          <Segmented
            value={view}
            onChange={onView}
            options={[
              ["split", "Split", <Columns2 key="s" size={11} />],
              ["together", "Together", <MapIcon key="t" size={11} />],
            ]}
          />
          {view === "split" && !stacked ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="text-neutral-500">Tiles</span>
                <Segmented
                  value={tileSize}
                  onChange={onTileSize}
                  // How many each size fits on this screen, so the trade-off
                  // is plain before anyone clicks.
                  options={Object.entries(TILE_SIZES).map(([key, size]) => [
                    key,
                    area.width ? `${size.label} · ${capacity(area.width, area.height, key).max}` : size.label,
                  ])}
                />
              </span>
            </>
          ) : null}
          {notShown.length ? (
            <span className="relative">
              <button
                onClick={() => setOverflowOpen((open) => !open)}
                className={`rounded-md px-2 py-0.5 text-[10px] font-bold ${
                  waitingSos ? "bg-ops-red/20 text-ops-red-200 hover:bg-ops-red/30" : "bg-ops-amber/15 text-ops-amber-200 hover:bg-ops-amber/25"
                }`}
              >
                +{notShown.length} not shown{waitingSos ? ` · ${waitingSos} SOS` : ""}
              </button>
              {overflowOpen ? (
                // However many are waiting, the list stays on screen and scrolls.
                <ul className="scrollbar-thin absolute left-0 top-full z-20 mt-1 max-h-[min(60vh,420px)] w-64 overflow-y-auto rounded-md border border-white/10 bg-neutral-950 py-1 shadow-xl">
                  <li className="sticky top-0 bg-neutral-950/95 px-2 py-1 text-[10px] text-neutral-500">
                    No room at this tile size. Pick one to show it first.
                  </li>
                  {overflowList.map((radio) => (
                    <li key={radio.uid}>
                      <button
                        onClick={() => {
                          setOverflowOpen(false);
                          onBringForward(radio.uid);
                        }}
                        className="flex w-full items-center gap-2 px-2 py-1 text-left hover:bg-white/10"
                      >
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: radio.colour }} />
                        <span className="min-w-0 flex-1 truncate">{radio.label}</span>
                        {radio.sos ? <span className="shrink-0 text-[9px] font-bold text-ops-red">SOS</span> : null}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </span>
          ) : null}
          {stacked ? <span className="ml-auto" /> : <span className="ml-auto text-[9px] text-neutral-600">Imagery © Esri</span>}
          <button
            onClick={onStopAll}
            className={`rounded-md bg-white/10 font-bold text-neutral-100 hover:bg-white/15 active:bg-white/20 ${
              stacked ? "px-3 py-1.5 text-[11px]" : "px-2.5 py-1 text-[10px]"
            }`}
          >
            Stop all
          </button>
        </div>
        {/* Floats over the top of the tiles rather than sitting in the bar, so
            a long message never wraps the bar and costs a row of tiles. */}
        <div className="relative z-20 -mt-2 h-0">
          {notice ? (
            <p className="absolute left-1/2 top-2 w-max max-w-[min(640px,100%)] -translate-x-1/2 rounded-md border border-ops-amber/40 bg-neutral-950/95 px-3 py-1.5 text-[11px] font-semibold text-ops-amber-200 shadow-xl">
              {notice}
            </p>
          ) : null}
        </div>

        {view === "together" ? (
          <TogetherView radios={radios} radioTracks={radioTracks} trails={trails} onStop={onStop} stacked={stacked} />
        ) : stacked ? (
          <div className="scrollbar-thin flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain" style={{ gap: TILE_GAP }}>
            {shown.map((radio) => (
              <TrackTile
                key={radio.uid}
                stacked
                radio={radio}
                radioTracks={radioTracks}
                trails={trails}
                maximised={maximised === radio.uid}
                hidden={Boolean(maximised) && maximised !== radio.uid}
                onMaximise={() => setMaximised((current) => (current === radio.uid ? null : radio.uid))}
                onStop={() => onStop(radio.uid)}
                onPause={() => onPause(radio.uid)}
                onResume={() => onResume(radio.uid)}
                onReplay={() => onReplay(radio.uid)}
              />
            ))}
            {!maximised ? (
              <>
                <AddTile stacked devices={devices} trackedIds={trackedIds} onTrack={onTrack} />
                <span className="shrink-0 pb-1 text-center text-[9px] text-neutral-600">Imagery © Esri</span>
              </>
            ) : null}
          </div>
        ) : (
          <div
            ref={areaRef}
            className="relative grid min-h-0 flex-1"
            style={{
              gap: TILE_GAP,
              gridTemplateColumns: `repeat(${grid.cols}, minmax(0, 1fr))`,
              gridTemplateRows: `repeat(${grid.rows}, minmax(0, 1fr))`,
            }}
          >
            {shown.map((radio) => (
              <TrackTile
                key={radio.uid}
                radio={radio}
                radioTracks={radioTracks}
                trails={trails}
                maximised={maximised === radio.uid}
                // Tiles under a maximised one stop drawing until they are back.
                hidden={Boolean(maximised) && maximised !== radio.uid}
                onMaximise={() => setMaximised((current) => (current === radio.uid ? null : radio.uid))}
                onStop={() => onStop(radio.uid)}
                onPause={() => onPause(radio.uid)}
                onResume={() => onResume(radio.uid)}
                onReplay={() => onReplay(radio.uid)}
                onDragStart={() => {
                  dragRef.current = radio.uid;
                }}
                onDrop={() => {
                  if (dragRef.current && dragRef.current !== radio.uid) onReorder(dragRef.current, radio.uid);
                  dragRef.current = null;
                }}
              />
            ))}
            {emptyCells > 0 && !maximised ? <AddTile devices={devices} trackedIds={trackedIds} onTrack={onTrack} addRadio={Boolean(addRadio)} /> : null}
          </div>
        )}
      </div>
    </>
  );
}
