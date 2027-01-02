type Release = "first" | "planned";

export function Status({ release }: { release: Release }) {
  switch (release) {
    case "first":
      return <span className="badge status">First Mac release</span>;
    case "planned":
      return <span className="badge status planned">Planned</span>;
    default: {
      const unhandled: never = release;
      return unhandled;
    }
  }
}

export function StatusRow({
  release,
  children,
}: {
  release: Release;
  children: string;
}) {
  return (
    <div className="status-row">
      <Status release={release} />
      <span>{children}</span>
    </div>
  );
}
