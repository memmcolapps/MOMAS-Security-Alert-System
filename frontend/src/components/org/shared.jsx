// Helpers shared by the organization page's tabs. UI pieces are in
// components/ui; date, time and count text is in lib/format.

export function unitOptionLabel(unit) {
  return unit.parent_name ? `${unit.parent_name} / ${unit.name}` : unit.name;
}
