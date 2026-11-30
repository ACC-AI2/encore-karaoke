import Link from "next/link";
import { CodeForm } from "@/components/code-form";
import { StartPartyLink } from "@/components/numeric-host";
import { ThemeRoot } from "@/components/theme-root";
import { getTheme } from "@/themes";

export default function Home() {
  return (
    <ThemeRoot theme={getTheme("classic")} decor="background">
      <div className="flex min-h-dvh flex-col">
        {/* Phone: one column. Laptop: the name on the left, the two ways in on the right. */}
        <main className="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center gap-12 px-5 pt-12 pb-12 lg:grid lg:max-w-6xl lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:items-center lg:gap-x-20 lg:px-10">
          {/* The name is sized from its own column (cqw), so it can never run under the right column. */}
          <header className="@container min-w-0">
            <h1 className="display display-case text-[clamp(4.5rem,30cqw,13rem)] text-ink">
              Encore
            </h1>
            <p className="mt-4 max-w-[26ch] text-xl text-muted">
              The TV plays the song. Every phone in the room is the remote.
            </p>
          </header>

          <div className="flex flex-col gap-12 lg:gap-10">
            <section aria-labelledby="start-heading" className="flex flex-col gap-3">
              <h2 id="start-heading" className="text-lg font-bold">
                Hosting tonight?
              </h2>
              <StartPartyLink />
              <p className="text-muted">
                This screen becomes the TV display. Songs are added from phones, or from a second
                tab on this computer.
              </p>
            </section>

            <section className="rounded-2xl border border-line bg-surface/80 p-5">
              <CodeForm />
            </section>
          </div>
        </main>
        {/* For the owner, small and quiet, out of the way of the two ways in. Anyone on this
          page sees it (a guest's "Back to the start" lands here); /admin asks for the password. */}
        <footer className="mx-auto w-full max-w-xl px-5 pb-[calc(1rem+var(--safe-bottom))] text-sm lg:max-w-6xl lg:px-10">
          <Link
            href="/admin"
            prefetch={false}
            className="inline-flex min-h-11 items-center rounded text-muted underline-offset-4 hover:text-ink hover:underline"
          >
            Admin
          </Link>
        </footer>
      </div>
    </ThemeRoot>
  );
}
