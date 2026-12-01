import {
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Key,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { motionDuration, prefersReducedMotion } from "./motion";
import { waitForExit } from "./presence-exit";

/**
 * Keeping a closed layer on screen long enough to leave.
 *
 * Every menu, dialog, palette, card and toast in the app used to be
 * `open && <X/>`: the frame `open` went false the element was gone, so each
 * had an entrance and none had an exit. This is the one place that changes.
 *
 * While a layer is closing it stays mounted, marked `data-presence="closing"`
 * on an ancestor, and the stylesheet turns each `motion-*` class under that
 * mark into its exit (the Motion block in `index.css`). It unmounts when the
 * exit animations it can find have finished, with a timeout behind them.
 * Under reduced motion, or with nothing animating, it unmounts at once.
 *
 * A closing layer is `inert` the moment it starts closing: focus leaves it and
 * clicks fall through to what is behind, so the exit never holds up the next
 * thing the reader does. Reopening mid-exit just returns it to `open`.
 */

export type PresenceState = "open" | "closing";

interface PresenceContextValue {
  state: PresenceState;
  /** Where a portal inside the layer registers its own mark, so its exit is waited for too. */
  register: (node: HTMLElement | null, previous?: HTMLElement | null) => void;
}

const PresenceContext = createContext<PresenceContextValue | null>(null);

/** How long a closing layer may stay before it is removed whatever its animations say. */
function exitFallbackMs(): number {
  // The longest exit (a toast's, 200ms) plus a frame or two of slack. The
  // animations normally report first; this only catches one that never does.
  return motionDuration("exit") + 100;
}

export interface Presence {
  /** Render nothing when false. */
  mounted: boolean;
  state: PresenceState;
  /** Attach to the element whose subtree carries the exit animations. */
  ref: (node: HTMLElement | null) => void;
}

/**
 * The state machine behind `<Presence>`, for a component that owns its own
 * `open` flag. Put `data-presence={state}` on the element given `ref`.
 */
export function usePresence(
  open: boolean,
  onExited?: () => void,
): Presence & { register: PresenceContextValue["register"] } {
  const [mounted, setMounted] = useState(open);
  // Reopening (or opening for the first time) mounts in the same render, the
  // way `open && <X/>` always did: an entrance must not wait a frame.
  if (open && !mounted) setMounted(true);

  const nodes = useRef(new Set<HTMLElement>());
  const onExitedRef = useRef(onExited);
  useLayoutEffect(() => {
    onExitedRef.current = onExited;
  });
  const register = useCallback((node: HTMLElement | null, previous?: HTMLElement | null) => {
    if (previous) nodes.current.delete(previous);
    if (node) nodes.current.add(node);
  }, []);
  const ownNode = useRef<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    register(node, ownNode.current);
    ownNode.current = node;
  }, [register]);

  // Layout effect, not a plain one: it runs after the `closing` mark is in the
  // DOM and before paint, so the exit animations the mark starts are already
  // there to be collected.
  useLayoutEffect(() => {
    if (open || !mounted) return;
    return waitForExit(
      [...nodes.current],
      { fallbackMs: exitFallbackMs(), reducedMotion: prefersReducedMotion() },
      () => {
        setMounted(false);
        onExitedRef.current?.();
      },
    );
  }, [open, mounted]);

  return { mounted, state: open ? "open" : "closing", ref, register };
}

/**
 * The mark a `usePresence` layer renders around itself: `data-presence`, the
 * `inert` that a closing layer gets, and the context a nested portal reads.
 * `display: contents`, so it adds no box and changes no layout.
 *
 * ```tsx
 * const presence = usePresence(open);
 * if (!presence.mounted) return null;
 * return <PresenceLayer presence={presence}>…</PresenceLayer>;
 * ```
 */
export function PresenceLayer({ presence, children }: { presence: ReturnType<typeof usePresence>; children: ReactNode }) {
  const { state, register, ref } = presence;
  const context = useMemo<PresenceContextValue>(() => ({ state, register }), [state, register]);
  return (
    <PresenceContext.Provider value={context}>
      <div ref={ref} data-presence={state} inert={state === "closing"} style={{ display: "contents" }}>
        {children}
      </div>
    </PresenceContext.Provider>
  );
}

/**
 * A layer that animates out as well as in, for a parent that mounts it
 * conditionally.
 *
 * ```tsx
 * <Presence>{menu && <BookContextMenu … />}</Presence>
 * ```
 *
 * Open is "children render something" unless `open` says otherwise. While
 * closing, the last children that were rendered open are kept, so a layer
 * whose data the parent has already cleared (`setMenu(null)`) still has
 * something to draw on its way out.
 *
 * A portal inside the layer leaves the mark's DOM subtree; render it with
 * `presencePortal` so it carries a mark of its own.
 */
export function Presence({ open, onExited, children }: { open?: boolean; onExited?: () => void; children: ReactNode }) {
  const isOpen = open ?? Boolean(children);
  const presence = usePresence(isOpen, onExited);
  // The children last seen open. State rather than a ref so render stays pure;
  // the update happens during render, which React allows for derived state
  // and settles in the same pass.
  const [kept, setKept] = useState<ReactNode>(isOpen ? children : null);
  if (isOpen && kept !== children) setKept(children);
  if (!presence.mounted) return null;
  return <PresenceLayer presence={presence}>{isOpen ? children : kept}</PresenceLayer>;
}

interface GroupItem {
  key: Key;
  element: ReactElement;
  open: boolean;
}

/** The group's items after `current` replaced what was there: anything gone stays, closing, where it stood. */
function mergeGroup(previous: readonly GroupItem[], current: readonly ReactElement[]): GroupItem[] {
  const result: GroupItem[] = current.map((element) => ({ key: element.key ?? "", element, open: true }));
  const live = new Set(result.map((item) => item.key));
  previous.forEach((item, index) => {
    if (live.has(item.key)) return;
    result.splice(Math.min(index, result.length), 0, { ...item, open: false });
  });
  return result;
}

const sameGroup = (a: readonly GroupItem[], b: readonly GroupItem[]) =>
  a.length === b.length
  && a.every((item, index) => item.key === b[index].key && item.element === b[index].element && item.open === b[index].open);

function flatten(children: ReactNode): ReactElement[] {
  if (Array.isArray(children)) return children.flatMap(flatten);
  return isValidElement(children) ? [children] : [];
}

/**
 * `<Presence>` for a list: each keyed child that drops out of `children`
 * stays where it was, closing, until its exit has played.
 *
 * ```tsx
 * <PresenceGroup>{cards.map((card) => <Card key={card.id} … />)}</PresenceGroup>
 * ```
 */
export function PresenceGroup({ children }: { children: ReactNode }) {
  // Flattened by hand: `Children.toArray` clones every element to rewrite its
  // key, and fresh element identities on each render would never let the
  // derived state below settle.
  const current = flatten(children);
  const [items, setItems] = useState<GroupItem[]>(() => mergeGroup([], current));
  const merged = mergeGroup(items, current);
  if (!sameGroup(items, merged)) setItems(merged);
  const drop = useCallback((key: Key) => {
    setItems((list) => list.filter((item) => item.key !== key || item.open));
  }, []);
  return (
    <>
      {merged.map((item) => (
        <Presence key={item.key} open={item.open} onExited={() => drop(item.key)}>
          {item.element}
        </Presence>
      ))}
    </>
  );
}

/** Whether the layer around this component is open or on its way out. `"open"` outside any `<Presence>`. */
export function usePresenceState(): PresenceState {
  return useContext(PresenceContext)?.state ?? "open";
}

function PortalMark({ children }: { children: ReactNode }) {
  const context = useContext(PresenceContext);
  const register = context?.register;
  const own = useRef<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    register?.(node, own.current);
    own.current = node;
  }, [register]);
  if (!context) return <>{children}</>;
  const closing = context.state === "closing";
  return (
    <div ref={ref} data-presence={context.state} inert={closing} style={{ display: "contents" }}>
      {children}
    </div>
  );
}

/**
 * `createPortal`, for a layer that may sit inside a `<Presence>`. The portal's
 * DOM is outside the presence mark, so it gets a mark of its own and its exit
 * is waited for like the rest.
 */
export function presencePortal(children: ReactNode, container: Element | DocumentFragment) {
  return createPortal(<PortalMark>{children}</PortalMark>, container);
}
