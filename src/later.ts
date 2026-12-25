/**
 * "Later": sessions the user set aside. They leave the grid and the Active
 * group and sit in a bar along the bottom of the main window, with an optional
 * day and note, until the user opens them again. Minimizing never stops the
 * session's process.
 *
 * This file has the data shape, day arithmetic and the day/note popup;
 * main.ts owns the bar itself and everything that touches session state.
 */

export interface Later {
  at: string;    // ISO instant it was set aside; orders items without a day
  due?: string;  // local calendar day, YYYY-MM-DD
  note?: string;
}

export function parseLater(raw: string | null | undefined): Later | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw);
    return v && typeof v.at === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Local calendar day `offset` days from today, as YYYY-MM-DD. */
export function localDay(offset = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function isDue(later: Later): boolean {
  return !!later.due && later.due <= localDay();
}

export function dayLabel(due: string): string {
  const today = localDay();
  if (due < today) return "Overdue";
  if (due === today) return "Today";
  if (due === localDay(1)) return "Tomorrow";
  const date = new Date(`${due}T12:00:00`);
  return due <= localDay(6)
    ? date.toLocaleDateString(undefined, { weekday: "short" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Due first, then upcoming by day, then undated in the order they were set aside. */
export function compareLater(a: Later, b: Later): number {
  return (a.due ?? "9999").localeCompare(b.due ?? "9999") || a.at.localeCompare(b.at);
}

function dayChoices(): { label: string; due?: string }[] {
  const untilMonday = (8 - new Date().getDay()) % 7 || 7;
  const choices: { label: string; due?: string }[] = [
    { label: "Today", due: localDay() },
    { label: "Tomorrow", due: localDay(1) },
  ];
  if (untilMonday > 1) choices.push({ label: "Monday", due: localDay(untilMonday) });
  choices.push({ label: "No date" });
  return choices;
}

let closePopup: (() => void) | null = null;

/**
 * Ask for a day and note. Picking a day submits; Enter in the note submits with
 * the highlighted day; Escape or a click elsewhere cancels.
 */
export function showLaterPopup(
  anchor: DOMRect | null,
  title: string,
  initial: { due?: string; note?: string },
  onSubmit: (choice: { due?: string; note?: string }) => void
): void {
  closePopup?.();

  const popup = document.createElement("div");
  popup.className = "later-popup";
  const heading = document.createElement("div");
  heading.className = "later-popup-title";
  heading.textContent = title;
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "Note (optional), Enter to save";
  input.value = initial.note ?? "";
  const days = document.createElement("div");
  days.className = "later-popup-days";
  popup.append(heading, input, days);

  const close = () => {
    document.removeEventListener("mousedown", onOutside, true);
    popup.remove();
    closePopup = null;
  };
  const onOutside = (e: MouseEvent) => {
    if (!popup.contains(e.target as Node)) close();
  };
  const submit = (due: string | undefined) => {
    const note = input.value.trim() || undefined;
    close();
    onSubmit({ due, note });
  };

  const choices = dayChoices();
  // An already-set day that isn't one of the presets stays available
  if (initial.due && !choices.some((c) => c.due === initial.due)) {
    choices.unshift({ label: dayLabel(initial.due), due: initial.due });
  }
  for (const choice of choices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = choice.label;
    btn.classList.toggle("selected", choice.due === initial.due);
    btn.addEventListener("click", () => submit(choice.due));
    days.appendChild(btn);
  }

  // Keep keys here: the app's Escape handler would interrupt the session
  popup.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Enter" && e.target === input && !e.isComposing) {
      e.preventDefault();
      submit(initial.due);
    }
  });

  document.body.appendChild(popup);
  const { width, height } = popup.getBoundingClientRect();
  const left = anchor ? anchor.right - width : (window.innerWidth - width) / 2;
  let top = anchor ? anchor.bottom + 6 : (window.innerHeight - height) / 3;
  if (anchor && top + height > window.innerHeight - 8) top = anchor.top - height - 6;
  popup.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
  popup.style.top = `${Math.max(8, top)}px`;

  document.addEventListener("mousedown", onOutside, true);
  closePopup = close;
  input.focus();
}
