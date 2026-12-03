// Joins class names, skipping empty ones: cx("a", on && "b", "c").
export function cx(...parts) {
  return parts.filter(Boolean).join(" ");
}
