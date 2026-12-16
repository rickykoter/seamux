# The regatta site

A single static page, `index.html`, with its posters in `assets/`. The logo is
the app icon (`app/crates/seamux-app/icons/icon.svg`), cropped to its tile as
`assets/logo.svg`, with PNG copies for the favicon and the Apple touch icon.
If the icon changes, regenerate those three. It is
published to GitHub Pages by `.github/workflows/site.yml` on every push to
main that touches `site/`.

The nine films are not in git. They live in a release named `site-media`, and
the workflow downloads them into `site/media/` at deploy time. To preview with
the films, copy the same files into `site/media/` (git ignores that folder),
then serve the folder: `python3 -m http.server -d site`.

| file in `site/media/` | film | length |
|---|---|---|
| `app-tour.mp4` | The app tour | 96 s |
| `families.mp4` | Families and the cloud | 70 s |
| `deep-plan.mp4` | deep-plan up close | 73 s |
| `lookout.mp4` | lookout up close | 57 s |
| `restack.mp4` | restack up close | 45 s |
| `humanize.mp4` | humanize up close | 41 s |
| `board.mp4` | The board | 48 s |
| `where.mp4` | Where it runs | 62 s |
| `proof.mp4` | How it knows it's done, the prime feature, in its own section under the hero | 326 s |

The install section ends with an "adopting" card: a prompt to hand to an agent
and links to `ADOPTING.md` and each plugin's guide on GitHub (`blob/main`, so
they resolve once those guides are on main). The hero has a button to it, and
the footer links the guide.

Everything on the page is inline CSS, inline SVG and inline scripts, with no
network fonts or libraries. Everything that moves (waves, boats, bunting,
scroll reveals, hover previews, the easter eggs) stops under the visitor's
reduced-motion setting, or when they press the "Still waters" button. There are
five easter eggs; the page's footer keeps count.

The page was judged over several rounds against WCAG 2.2 AA at 390 and 1280 px.
The whimsy layer (motion, texture, scroll features, eggs) was added after those
rounds and has had only a manual check.
