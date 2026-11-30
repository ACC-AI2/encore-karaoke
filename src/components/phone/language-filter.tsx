"use client";

import { useId, useState } from "react";

/** What a phone searches: everything, or songs in one language (`SearchOptions.language`). */
export type SearchLanguage = "any" | "en" | "th" | "id";

const OPTIONS: { value: SearchLanguage; label: string }[] = [
  { value: "any", label: "All languages" },
  { value: "en", label: "English" },
  { value: "th", label: "Thai (ไทย)" },
  { value: "id", label: "Indonesian (Bahasa Indonesia)" },
];

export const LANGUAGE_KEY = "encore:search-language";

function isLanguage(value: unknown): value is SearchLanguage {
  return OPTIONS.some((o) => o.value === value);
}

/** This phone's last choice; "any" when none, or when storage is blocked. */
export function loadLanguage(): SearchLanguage {
  try {
    const stored = localStorage.getItem(LANGUAGE_KEY);
    return isLanguage(stored) ? stored : "any";
  } catch {
    return "any";
  }
}

function saveLanguage(value: SearchLanguage) {
  try {
    if (value === "any") localStorage.removeItem(LANGUAGE_KEY);
    else localStorage.setItem(LANGUAGE_KEY, value);
  } catch {
    /* private mode: remembered until the page closes */
  }
}

/** The language choice, remembered per phone in localStorage. */
export function useSearchLanguage() {
  const [language, setLanguage] = useState<SearchLanguage>(loadLanguage);
  const choose = (value: SearchLanguage) => {
    setLanguage(value);
    saveLanguage(value);
  };
  return [language, choose] as const;
}

/**
 * "Songs in": a dropdown that starts on All languages. A native select, so a
 * phone shows its own picker and more languages cost no room. Fits a 360 px phone.
 */
export function LanguageFilter({
  value,
  onChange,
}: {
  value: SearchLanguage;
  onChange: (value: SearchLanguage) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-center gap-3" data-testid="language-filter">
      <label htmlFor={id} className="shrink-0 text-muted">
        Songs in
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => {
          if (isLanguage(e.target.value)) onChange(e.target.value);
        }}
        className="min-h-12 min-w-0 flex-1 rounded-xl border-2 border-line bg-surface px-3 text-base font-bold text-ink focus-visible:outline focus-visible:outline-3 focus-visible:outline-focus"
      >
        {OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}
