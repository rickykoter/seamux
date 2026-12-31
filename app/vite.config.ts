import { defineConfig } from "vite";

// The pages live in ui/ and build to dist/, which tauri.conf.json serves.
// guest.html is a second entry: the page a share's guests open, served by
// the share server from the app's bundle (plan share-session). phone.html is
// a third: the page the person's own phone opens (plan phone-access). Paths
// are from app/, where the build runs.
export default defineConfig({
  root: "ui",
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "safari16",
    rolldownOptions: {
      input: {
        main: "ui/index.html",
        guest: "ui/guest.html",
        phone: "ui/phone.html",
      },
    },
  },
});
