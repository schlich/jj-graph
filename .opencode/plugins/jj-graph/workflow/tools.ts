// The programs the workflow views run. The flake's
// `opencode-plugin.withWorkflowTools` replaces this file with one naming them
// by store path; these bare names fall back to PATH.
export default {
  git: "git",
  jj: "jj",
  gh: "gh",
  xs: "xs",
  luvus: "luvus",
  /** Delivers a luvus task in one step; the Tasks actions offer it only when it is installed. */
  luvusShip: "luvus-ship",
  xdgOpen: "xdg-open",
  wlCopy: "wl-copy",
};

/** The GitHub repository nixos-switch-main applies, for links to the commit a generation came from. */
export const switchRepository: string | undefined = undefined;
