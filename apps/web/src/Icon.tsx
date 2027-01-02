const paths = {
  sun: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0",
  moon: "M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10Z",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  book: "M12 6Q7 3 2 5v15q5-2 10 1 5-3 10-1V5q-5-2-10 1v15",
  external: "M6 18 18 6M7 6h11v11",
  chevron: "m6 9 6 6 6-6",
  shield: "M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM9 12l2 2 4-5",
  play: "M6 4.6Q6 3 7.5 4l12 7q1.5 1 0 2l-12 7Q6 21 6 19.4Z",
  pause: "M6 5h3v14H6zM15 5h3v14h-3z",
  github:
    "M12 1a11 11 0 0 0-3.48 21.44c.55.1.75-.24.75-.53v-2.05c-3.06.67-3.71-1.29-3.71-1.29-.5-1.27-1.22-1.61-1.22-1.61-1-.69.08-.67.08-.67 1.1.08 1.69 1.14 1.69 1.14.98 1.68 2.58 1.2 3.21.92.1-.71.39-1.2.7-1.47-2.44-.28-5.01-1.22-5.01-5.44 0-1.2.43-2.19 1.13-2.96-.11-.28-.49-1.4.11-2.91 0 0 .93-.3 3.03 1.13A10.5 10.5 0 0 1 12 6.33c.94 0 1.88.13 2.75.37 2.1-1.43 3.02-1.13 3.02-1.13.61 1.51.23 2.63.12 2.91a4.3 4.3 0 0 1 1.13 2.96c0 4.23-2.58 5.16-5.03 5.43.4.34.75 1.01.75 2.04v3c0 .3.2.64.76.53A11 11 0 0 0 12 1Z",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2",
  mic: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0m-7 7v4",
  screen: "M3 4h18v13H3zM8 21h8m-4-4v4",
  wave: "M2 10v4m4-8v12m4-16v20m4-15v10m4-12v14m4-9v4",
  note: "M5 3h10l4 4v14H5zM9 11h6m-6 4h4",
  camera: "M2 7h5l2-3h6l2 3h5v13H2zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  pen: "M3 21l1-5L17 3l4 4L8 20zM14 6l4 4",
  bookmark: "M6 3h12v18l-6-4-6 4z",
  hide: "M3 3l18 18m-11-4q-5 0-8-5l3-4m5-2q7-1 12 6l-3 4m-9-6a3 3 0 0 0 4 4",
  check: "m5 12 5 5L20 6",
  copy: "M9 9h11v12H9zM15 6V3H4v12h2",
  phone: "M7 2h10v20H7zM11 19h2",
  menu: "M3 8h18M3 16h18",
  close: "m5 5 14 14M5 19 19 5",
};
export type SymbolName = keyof typeof paths;
export function Icon({ name, size = 17 }: { name: SymbolName; size?: number }) {
  const solid = name === "play" || name === "pause" || name === "github";
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={solid ? "currentColor" : "none"}
      stroke={solid ? "none" : "currentColor"}
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
