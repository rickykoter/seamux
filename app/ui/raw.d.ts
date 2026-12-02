// A file imported as its text (Vite's ?raw), as board.ts takes board.html.
declare module "*?raw" {
  const text: string;
  export default text;
}
