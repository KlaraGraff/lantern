/**
 * Every icon in the app comes through this file. Components import from here,
 * with the `.ts` extension (the unit tests load this file straight from Node),
 * never from an icon package (eslint `no-restricted-imports` enforces it), so
 * the whole app shares one line weight and a swap of the set is a one-file job.
 *
 * The look: thin ink lines, one weight. Phosphor's `light` at 16px and up;
 * below that a light line breaks up on a 1x display, so small icons take
 * `regular`. Colour is `currentColor` — an icon is ink, and takes the accent
 * only where it reports state.
 *
 * Callers keep the props they always passed:
 *   - `strokeWidth` is a request for emphasis (the current tab, a check mark),
 *     and maps onto a heavier weight.
 *   - `fill="currentColor"` asks for the solid shape (the stop square).
 */
import { createElement, forwardRef } from "react";
import type { ForwardRefExoticComponent, RefAttributes, SVGProps } from "react";
import type { Icon as PhosphorIcon, IconWeight } from "@phosphor-icons/react";
import {
  AppWindowIcon,
  ArrowClockwiseIcon,
  ArrowCounterClockwiseIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowLineDownIcon,
  ArrowLineRightIcon,
  ArrowRightIcon,
  ArrowSquareOutIcon,
  ArrowUUpLeftIcon,
  ArrowUUpRightIcon,
  ArrowUpIcon,
  ArrowsClockwiseIcon,
  ArrowsDownUpIcon,
  ArrowsLeftRightIcon,
  ArrowsSplitIcon,
  BookBookmarkIcon,
  BookIcon,
  BookOpenIcon,
  BookOpenTextIcon,
  BookmarkSimpleIcon,
  BookmarksIcon,
  BooksIcon,
  BugIcon,
  CalendarDotsIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpIcon,
  ChartBarIcon,
  ChatCircleDotsIcon,
  ChatIcon,
  ChatTextIcon,
  ChatsIcon,
  CheckCircleIcon,
  CheckIcon,
  CheckSquareIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  ClipboardTextIcon,
  ClockCounterClockwiseIcon,
  ClockIcon,
  CloudArrowDownIcon,
  CopyIcon,
  CopySimpleIcon,
  CurrencyCircleDollarIcon,
  CursorIcon,
  DatabaseIcon,
  DeviceMobileIcon,
  DotsSixIcon,
  DotsSixVerticalIcon,
  DotsThreeIcon,
  DownloadSimpleIcon,
  EyeIcon,
  EyeSlashIcon,
  EyedropperIcon,
  FileTextIcon,
  FileXIcon,
  FolderMinusIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GearSixIcon,
  GitForkIcon,
  GithubLogoIcon,
  GlobeIcon,
  GraduationCapIcon,
  GridFourIcon,
  HardDriveIcon,
  HighlighterIcon,
  HouseIcon,
  ImageSquareIcon,
  InfoIcon,
  KeyIcon,
  KeyboardIcon,
  LaptopIcon,
  LayoutIcon,
  LightbulbIcon,
  ListBulletsIcon,
  ListMagnifyingGlassIcon,
  LockKeyIcon,
  MagnifyingGlassIcon,
  MagnifyingGlassMinusIcon,
  MinusIcon,
  MonitorIcon,
  MoonIcon,
  NoteIcon,
  NotePencilIcon,
  PathIcon,
  PauseIcon,
  PencilLineIcon,
  PencilSimpleIcon,
  PlayIcon,
  PlusIcon,
  PulseIcon,
  PushPinIcon,
  PushPinSlashIcon,
  QuestionIcon,
  QuotesIcon,
  ScalesIcon,
  ScanIcon,
  ShieldIcon,
  ShieldWarningIcon,
  SidebarSimpleIcon,
  SignInIcon,
  SignOutIcon,
  SkipBackIcon,
  SkipForwardIcon,
  SlidersHorizontalIcon,
  SortAscendingIcon,
  SortDescendingIcon,
  SpeakerHighIcon,
  SpeakerXIcon,
  SpinnerIcon,
  SquaresFourIcon,
  StackIcon,
  StopIcon,
  SunIcon,
  TargetIcon,
  TerminalIcon,
  TextAaIcon,
  TimerIcon,
  TranslateIcon,
  TrashIcon,
  UploadSimpleIcon,
  UserIcon,
  UserPlusIcon,
  WarningCircleIcon,
  WarningIcon,
  XCircleIcon,
  XIcon,
} from "@phosphor-icons/react";

/**
 * The six icon sizes (docs/design/ui.md#icon-sizes, maple 2026-12-05, I1). An
 * icon follows the text beside it:
 *   12  beside a caption (`text-micro`, `text-caption`)
 *   14  beside body text (`text-body`, `text-callout`)
 *   16  in a button, a list row, a toolbar of small buttons
 *   20  in the navigation rail; a page's error mark
 *   24  the phone's tab bar; the picture on an empty list
 *   32  the picture of a whole page's state (review finished, export done)
 * `size` takes only these, so the type checker holds the ladder;
 * `scripts/check-design.mjs` (rule `icon-size`) says the same in lint, and
 * `scripts/codemods/icon-ladder.mjs` folds strays back onto it.
 */
export const ICON_SIZES = [12, 14, 16, 20, 24, 32] as const;
export type IconSize = (typeof ICON_SIZES)[number];

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "ref"> {
  size?: IconSize;
  strokeWidth?: number | string;
}

export type IconComponent = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>;

/** Below this size a light line is thinner than a device pixel at 1x. */
const SMALL = 16;

function weightFor({ size = 24, strokeWidth, fill }: IconProps): IconWeight {
  if (fill && fill !== "none") return "fill";
  const emphasis = Number(strokeWidth ?? 0);
  if (emphasis >= 2.4) return "bold";
  return Number(size) < SMALL || emphasis >= 1.9 ? "regular" : "light";
}

function ink(Glyph: PhosphorIcon): IconComponent {
  const Inked = forwardRef<SVGSVGElement, IconProps>(function Inked({ size = 24, strokeWidth, fill, ...rest }, ref) {
    return createElement(Glyph, { ref, size, weight: weightFor({ size, strokeWidth, fill }), ...rest });
  });
  Inked.displayName = Glyph.displayName;
  return Inked;
}

/**
 * Lantern's own mark for the assistant: a small lamp flame. It stands wherever
 * the app says "this is the AI" — the generic sparkles every AI product uses
 * said nothing about this one.
 */
export const AiMark: IconComponent = forwardRef<SVGSVGElement, IconProps>(function AiMark(
  { size = 24, strokeWidth, fill, ...rest },
  ref,
) {
  const weight = weightFor({ size, strokeWidth, fill });
  const line = weight === "bold" ? 2.25 : weight === "light" ? 1.125 : 1.5;
  return createElement(
    "svg",
    {
      ref,
      xmlns: "http://www.w3.org/2000/svg",
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: line,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      ...rest,
    },
    createElement("path", {
      fill: weight === "fill" ? "currentColor" : "none",
      d: "M12.3 2.6c.6 3.4 5.2 5.9 5.2 10.6a5.5 5.5 0 0 1-11 .1c0-2.4 1.2-4.1 2.6-5.2.3 1.6 1.1 2.5 2.1 2.8-.6-3-.2-5.9 1.1-8.3Z",
    }),
    createElement("path", { d: "M8.2 21.4c2.5.3 5.1.3 7.6 0" }),
  );
});

export const Activity = ink(PulseIcon);
export const AlertCircle = ink(WarningCircleIcon);
export const AlertTriangle = ink(WarningIcon);
export const AppWindow = ink(AppWindowIcon);
export const ArrowDown = ink(ArrowDownIcon);
export const ArrowDownAZ = ink(SortAscendingIcon);
export const ArrowDownToLine = ink(ArrowLineDownIcon);
export const ArrowDownWideNarrow = ink(SortDescendingIcon);
export const ArrowLeft = ink(ArrowLeftIcon);
export const ArrowRight = ink(ArrowRightIcon);
export const ArrowRightFromLine = ink(ArrowLineRightIcon);
export const ArrowRightLeft = ink(ArrowsLeftRightIcon);
export const ArrowUp = ink(ArrowUpIcon);
export const ArrowUpDown = ink(ArrowsDownUpIcon);
export const ArrowUpWideNarrow = ink(SortAscendingIcon);
export const BarChart3 = ink(ChartBarIcon);
export const Book = ink(BookIcon);
export const BookA = ink(BookOpenTextIcon);
export const BookMarked = ink(BookBookmarkIcon);
export const BookOpen = ink(BookOpenIcon);
export const BookOpenCheck = ink(BookOpenTextIcon);
export const BookText = ink(BookOpenTextIcon);
export const BookX = ink(BookIcon);
export const Bookmark = ink(BookmarkSimpleIcon);
export const BookmarkCheck = ink(BookmarksIcon);
export const BookmarkPlus = ink(BookmarkSimpleIcon);
export const Bug = ink(BugIcon);
export const CalendarDays = ink(CalendarDotsIcon);
export const Check = ink(CheckIcon);
export const CheckCircle2 = ink(CheckCircleIcon);
export const CheckSquare = ink(CheckSquareIcon);
export const ChevronDown = ink(CaretDownIcon);
export const ChevronLeft = ink(CaretLeftIcon);
export const ChevronRight = ink(CaretRightIcon);
export const ChevronUp = ink(CaretUpIcon);
export const CircleDashed = ink(CircleDashedIcon);
export const CircleDollarSign = ink(CurrencyCircleDollarIcon);
export const CircleHelp = ink(QuestionIcon);
export const ClipboardList = ink(ClipboardTextIcon);
export const Clock = ink(ClockIcon);
export const CloudDownload = ink(CloudArrowDownIcon);
export const Copy = ink(CopyIcon);
export const CopyPlus = ink(CopySimpleIcon);
export const Database = ink(DatabaseIcon);
export const Download = ink(DownloadSimpleIcon);
export const ExternalLink = ink(ArrowSquareOutIcon);
export const Eye = ink(EyeIcon);
export const EyeOff = ink(EyeSlashIcon);
export const FileText = ink(FileTextIcon);
export const FileWarning = ink(FileXIcon);
export const FolderMinus = ink(FolderMinusIcon);
export const FolderOpen = ink(FolderOpenIcon);
export const FolderPlus = ink(FolderPlusIcon);
export const GitFork = ink(GitForkIcon);
export const Github = ink(GithubLogoIcon);
export const Globe = ink(GlobeIcon);
export const GraduationCap = ink(GraduationCapIcon);
export const Grid2x2 = ink(GridFourIcon);
export const GripHorizontal = ink(DotsSixIcon);
export const GripVertical = ink(DotsSixVerticalIcon);
export const HardDrive = ink(HardDriveIcon);
export const Highlighter = ink(HighlighterIcon);
export const History = ink(ClockCounterClockwiseIcon);
export const House = ink(HouseIcon);
export const ImagePlus = ink(ImageSquareIcon);
export const Import = ink(DownloadSimpleIcon);
export const Info = ink(InfoIcon);
export const KeyRound = ink(KeyIcon);
export const Keyboard = ink(KeyboardIcon);
export const Languages = ink(TranslateIcon);
export const Laptop = ink(LaptopIcon);
export const Layers = ink(StackIcon);
export const LayoutGrid = ink(SquaresFourIcon);
export const LayoutPanelTop = ink(LayoutIcon);
export const Library = ink(BooksIcon);
export const Lightbulb = ink(LightbulbIcon);
export const List = ink(ListBulletsIcon);
export const Loader = ink(SpinnerIcon);
export const Loader2 = ink(CircleNotchIcon);
export const LockKeyhole = ink(LockKeyIcon);
export const LogIn = ink(SignInIcon);
export const LogOut = ink(SignOutIcon);
export const MessageCircleQuestion = ink(ChatCircleDotsIcon);
export const MessageSquare = ink(ChatIcon);
export const MessageSquareMore = ink(ChatCircleDotsIcon);
export const MessageSquareQuote = ink(ChatTextIcon);
export const MessageSquareText = ink(ChatTextIcon);
export const MessagesSquare = ink(ChatsIcon);
export const Minus = ink(MinusIcon);
export const Monitor = ink(MonitorIcon);
export const Moon = ink(MoonIcon);
export const MoreHorizontal = ink(DotsThreeIcon);
export const MousePointer2 = ink(CursorIcon);
export const NotebookPen = ink(NotePencilIcon);
export const PanelRightOpen = ink(SidebarSimpleIcon);
export const Pause = ink(PauseIcon);
export const PenLine = ink(PencilLineIcon);
export const Pencil = ink(PencilSimpleIcon);
export const Pin = ink(PushPinIcon);
export const PinOff = ink(PushPinSlashIcon);
export const Pipette = ink(EyedropperIcon);
export const Play = ink(PlayIcon);
export const Plus = ink(PlusIcon);
export const Quote = ink(QuotesIcon);
export const Radar = ink(TargetIcon);
export const Redo2 = ink(ArrowUUpRightIcon);
export const RefreshCw = ink(ArrowsClockwiseIcon);
export const RotateCcw = ink(ArrowCounterClockwiseIcon);
export const RotateCw = ink(ArrowClockwiseIcon);
export const Route = ink(PathIcon);
export const Save = ink(CheckIcon);
export const Scale = ink(ScalesIcon);
export const ScanSearch = ink(ScanIcon);
export const ScanText = ink(ScanIcon);
export const Search = ink(MagnifyingGlassIcon);
export const SearchCheck = ink(ListMagnifyingGlassIcon);
export const SearchX = ink(MagnifyingGlassMinusIcon);
export const Settings = ink(GearSixIcon);
export const Shield = ink(ShieldIcon);
export const ShieldAlert = ink(ShieldWarningIcon);
export const SkipBack = ink(SkipBackIcon);
export const SkipForward = ink(SkipForwardIcon);
export const SlidersHorizontal = ink(SlidersHorizontalIcon);
export const Smartphone = ink(DeviceMobileIcon);
export const Split = ink(ArrowsSplitIcon);
export const Square = ink(StopIcon);
export const StickyNote = ink(NoteIcon);
export const Sun = ink(SunIcon);
export const Terminal = ink(TerminalIcon);
export const Timer = ink(TimerIcon);
export const Trash2 = ink(TrashIcon);
export const TriangleAlert = ink(WarningIcon);
export const Type = ink(TextAaIcon);
export const Undo2 = ink(ArrowUUpLeftIcon);
export const Upload = ink(UploadSimpleIcon);
export const UserPlus = ink(UserPlusIcon);
export const UserRound = ink(UserIcon);
export const Volume2 = ink(SpeakerHighIcon);
export const VolumeX = ink(SpeakerXIcon);
export const X = ink(XIcon);
export const XCircle = ink(XCircleIcon);
