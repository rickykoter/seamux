/** A pairing code as the Mac and the phone both show it: "123 456". */
export const spaced = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;
