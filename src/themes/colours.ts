/** Spoken names for the colours themes offer, so choice never relies on colour alone. */
const NAMES: Record<string, string> = {
  "#FFB23F": "Amber",
  "#FF7AA2": "Pink",
  "#7DF9E0": "Mint",
  "#9B8CFF": "Lavender",
  "#7BD66F": "Green",
  "#FF8A5B": "Orange",
  "#5EC8FF": "Sky blue",
  "#F5F1E8": "Cream",
  "#D7382E": "Berry red",
  "#F7C65B": "Gold",
  "#3FAE6A": "Holly green",
  "#FFF8EC": "Snow white",
  "#9FE6FF": "Ice blue",
  "#E77FB0": "Rose",
  "#B98CFF": "Violet",
  "#FF9F45": "Tangerine",
  "#E4BC5E": "Gold",
  "#FFFFFF": "White",
  "#C9C9C9": "Silver",
};

export function colourName(hex: string): string {
  return NAMES[hex.toUpperCase()] ?? hex;
}
