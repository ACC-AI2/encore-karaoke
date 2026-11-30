"use client";

import type { ReactNode } from "react";
import { browserFamily, type BrowserFamily } from "./environment";

export const YT_ACCOUNT_URL = "https://www.youtube.com/account";
export const YT_MEMBERSHIPS_URL = "https://www.youtube.com/paid_memberships";
const YT_HELP_ADS_URL = "https://support.google.com/youtube/answer/7437519";

export function NewTabLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="pc-link">
      {children}
      <span className="pc-sr"> (opens a new tab)</span>
    </a>
  );
}

function BrowserSteps({
  family,
  current,
  title,
  children,
}: {
  family: BrowserFamily;
  current: BrowserFamily;
  title: string;
  children: ReactNode;
}) {
  return (
    <details className="pc-browser" open={family === current} data-browser={family}>
      <summary>{title}</summary>
      <div className="pc-browser-body">{children}</div>
    </details>
  );
}

/**
 * What to try when an ad played, for a non-developer, most likely cause first.
 * `host` is this page's host name, for the "allow cookies on this site" steps.
 */
export function AdsAdvice({ host, userAgent }: { host: string; userAgent: string }) {
  const current = browserFamily(userAgent);
  return (
    <div className="pc-advice" data-testid="playback-advice">
      <h3 className="pc-advice-title">How to stop the ads</h3>
      <p>
        The video player on this page is YouTube&rsquo;s own. It skips ads only when it can see that
        this browser is signed in to YouTube with Premium. Try these in order, then run the check
        again.
      </p>
      <ol className="pc-advice-list">
        <li>
          <b>Check the account.</b> Open{" "}
          <NewTabLink href={YT_MEMBERSHIPS_URL}>your YouTube memberships</NewTabLink>. It should
          list YouTube Premium. If it doesn&rsquo;t, switch to the account that pays for Premium
          (your picture at the top right of YouTube, then &ldquo;Switch account&rdquo;).
        </li>
        <li>
          <b>Use a normal window, not a private one.</b> Private and incognito windows hide your
          YouTube sign-in from videos on other sites. Close it and open Encore in an ordinary
          window.
        </li>
        <li>
          <b>Let YouTube use its cookies on this page.</b> Many browsers stop videos on other sites
          from seeing your YouTube sign-in. The steps for this browser are open below.
          <div className="pc-browsers">
            <BrowserSteps family="chrome" current={current} title="Chrome">
              <p>
                Chrome allows this unless it has been switched off. Open Settings, then Privacy and
                security, then Third-party cookies. Choose &ldquo;Allow third-party cookies&rdquo;,
                or keep them blocked and, under &ldquo;Allowed to use third-party cookies&rdquo;,
                choose Add and type <code>{host}</code>.
              </p>
            </BrowserSteps>
            <BrowserSteps family="edge" current={current} title="Edge">
              <p>
                Open Settings, then Privacy, search, and services. If Tracking prevention is on
                Strict, set it to Balanced. Then open Cookies and site permissions, then Manage and
                delete cookies and site data: turn off &ldquo;Block third-party cookies&rdquo;, or
                under Allow choose Add and type <code>[*.]youtube.com</code>.
              </p>
            </BrowserSteps>
            <BrowserSteps family="safari" current={current} title="Safari">
              <p>
                Safari blocks this by default. If Safari asks whether youtube.com may use cookies on
                this page, choose Allow. Otherwise, on a Mac open Safari, then Settings, then
                Privacy, and untick &ldquo;Prevent cross-site tracking&rdquo;. On an iPhone or iPad
                open Settings, then Apps, then Safari (on older versions just Settings, then
                Safari), and turn off &ldquo;Prevent Cross-Site Tracking&rdquo;. This applies to
                every website, so you may want to turn it back on after the party.
              </p>
            </BrowserSteps>
            <BrowserSteps family="firefox" current={current} title="Firefox">
              <p>
                Click the shield to the left of the address bar and turn off Enhanced Tracking
                Protection for this site. The page reloads.
              </p>
            </BrowserSteps>
          </div>
        </li>
        <li>
          <b>Reload this page and run the check again.</b> Try two or three test videos.
        </li>
        <li>
          <b>Still ads?</b> Some browsers never let a video on another site see the sign-in. Chrome
          on a laptop, signed in to YouTube and casting its tab to the TV, is the setup most likely
          to work. YouTube&rsquo;s own help for this is{" "}
          <NewTabLink href={YT_HELP_ADS_URL}>&ldquo;I see ads on YouTube videos&rdquo;</NewTabLink>.
        </li>
      </ol>
    </div>
  );
}
