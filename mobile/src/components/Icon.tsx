/**
 * Monochrome outline icons (stroke = currentColor equivalent). Paths ported
 * verbatim from the PWA's ICONS registry so glyphs match the web app.
 */
import React from 'react';
import Svg, { Circle, Path, Rect } from 'react-native-svg';

export type IconName =
  | 'heartPulse' | 'wind' | 'droplet' | 'gauge' | 'info' | 'download' | 'upload'
  | 'x' | 'check' | 'edit' | 'bike' | 'footprints' | 'legsUp' | 'activity'
  | 'heart' | 'target' | 'barbell' | 'car' | 'flame' | 'zap' | 'pill' | 'alert'
  | 'sparkles' | 'rocket' | 'moon' | 'user' | 'chevron' | 'chevronLeft' | 'chevronRight'
  | 'arrowLeft' | 'arrowUp' | 'standing' | 'stairs' | 'poop' | 'cup' | 'salt' | 'utensils' | 'scale' | 'search'
  | 'bulb' | 'star' | 'brain' | 'virus' | 'clipboard' | 'smile' | 'ai' | 'chart'
  | 'trendUp' | 'trendDown' | 'triangle' | 'checklist' | 'cell' | 'gut'
  | 'bluetooth' | 'watch' | 'plus' | 'trash' | 'settings' | 'sun' | 'play' | 'stop'
  | 'camera' | 'lock' | 'bell' | 'clock' | 'eye' | 'eyeOff' | 'minimize' | 'calendar' | 'dots'
  | 'battery' | 'external' | 'stethoscope' | 'report';

const P: Record<IconName, string[]> = {
  // A page with a folded corner and a small bar chart: the Reports tab.
  report: ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4', 'M8 18v-2', 'M12 18v-6', 'M16 18v-4'],
  stethoscope: ['M11 2v2', 'M5 2v2', 'M5 3H4a2 2 0 0 0-2 2v4a6 6 0 0 0 12 0V5a2 2 0 0 0-2-2h-1', 'M8 15a6 6 0 0 0 12 0v-3'],
  heartPulse: ['M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z', 'M3.22 12H9.5l.6-1.3 1.9 4.6 2-7 1.5 3.7h5.27'],
  wind: ['M12.8 19.6A2 2 0 1 0 14 16H2', 'M17.5 8a2.5 2.5 0 1 1 2 4H2', 'M9.8 4.4A2 2 0 1 1 11 8H2'],
  droplet: ['M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z'],
  gauge: ['m12 14 4-4', 'M3.34 19a10 10 0 1 1 17.32 0'],
  // Battery with a charging bolt (Lucide battery-charging): the pacing budget.
  battery: ['M15 7h1a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-2', 'M6 7H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h1', 'm11 7-3 5h4l-3 5', 'M22 11v2'],
  info: ['M12 16v-4', 'M12 8h.01'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'],
  x: ['M18 6 6 18', 'm6 6 12 12'],
  check: ['M20 6 9 17l-5-5'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'],
  bike: ['M12 17.5V14l-3-3 4-3 2 3h2'],
  footprints: ['M4 16v-2.4C4 11.5 3 10.5 3 8c0-2.7 1.5-6 4.5-6C9.4 2 10 3.8 10 5.5c0 3.1-2 5.7-2 8.7V16a2 2 0 1 1-4 0Z', 'M20 20v-2.4c0-2.1 1-3.1 1-5.6 0-2.7-1.5-6-4.5-6C14.6 6 14 7.8 14 9.5c0 3.1 2 5.7 2 8.7V20a2 2 0 1 0 4 0Z', 'M16 17h4', 'M4 13h4'],
  legsUp: ['M8 12l4-4 4 4', 'M12 16V8'],
  activity: ['M22 12h-4l-3 9L9 3l-3 9H2'],
  heart: ['M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z'],
  target: [],
  barbell: ['M4 9v6', 'M7 7v10', 'M17 7v10', 'M20 9v6', 'M7 12h10'],
  car: ['M5 13l1.5-4.5A2 2 0 0 1 8.4 7h7.2a2 2 0 0 1 1.9 1.5L19 13', 'M5 13h14a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1', 'M6 18H5a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1'],
  flame: ['M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z'],
  zap: ['M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z'],
  pill: ['m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z', 'm8.5 8.5 7 7'],
  alert: ['M12 8v4', 'M12 16h.01'],
  sparkles: ['M12 3l1.6 4.6L18 9.2l-4.4 1.6L12 15.4l-1.6-4.6L6 9.2l4.4-1.6z', 'M18 14l.8 2.2L21 17l-2.2.8L18 20l-.8-2.2L15 17l2.2-.8z'],
  rocket: ['M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z', 'm12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z', 'M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0', 'M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5'],
  moon: ['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'],
  user: ['M4 21a8 8 0 0 1 16 0'],
  chevron: ['m6 9 6 6 6-6'],
  chevronLeft: ['m15 18-6-6 6-6'],
  chevronRight: ['m9 18 6-6-6-6'],
  external: ['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'],
  arrowLeft: ['M19 12H5', 'm12 19-7-7 7-7'],
  arrowUp: ['M12 19V5', 'm5 12 7-7 7 7'],
  standing: ['m9 20 3-6 3 6', 'm6 9 6 2 6-2', 'M12 11v3'],
  stairs: ['M11 6v4', 'M8 8l3-1 3 1.5', 'M11 10l-2.5 4', 'M11 10l3-1 1.5 4', 'M3 20h4v-3h4v-3h4v-3h4'],
  poop: ['M7.5 21h9a3 3 0 0 0 1.6-5.5A3 3 0 0 0 16 10a3 3 0 0 0-3-4 3 3 0 0 0-2 .8A3 3 0 0 0 8 10a3 3 0 0 0-2.1 5.5A3 3 0 0 0 7.5 21Z', 'M10.5 15h.01', 'M13.5 15h.01'],
  cup: ['M6 3h12l-1.1 15.3a2 2 0 0 1-2 1.7H9.1a2 2 0 0 1-2-1.7L6 3Z', 'M6.5 9.5h11'],
  // Salt shaker: a domed, perforated cap on a tapered glass body. The holes are
  // filled dots in EXTRAS, since a stroked circle that small closes into a blob.
  salt: ['M7.5 10V8.5a4.5 4.5 0 0 1 9 0V10', 'M6.5 10h11', 'M7.6 10l1 9.6a1.6 1.6 0 0 0 1.6 1.4h3.6a1.6 1.6 0 0 0 1.6-1.4l1-9.6', 'M8.6 14h6.8'],
  utensils: ['M3 2v7c0 1.1.9 2 2 2h0c1.1 0 2-.9 2-2V2', 'M5 11v11', 'M19 2c-1.7 0-3 1.8-3 4v5h3', 'M19 2v20'],
  scale: ['M12 3v18', 'M7 21h10', 'M5 7h14', 'M5 7l-3 6a3 3 0 0 0 6 0z', 'M19 7l3 6a3 3 0 0 1-6 0z'],
  search: ['m21 21-4.3-4.3'],
  bulb: ['M9 18h6', 'M10 21h4', 'M12 3a6 6 0 0 0-4 10.5c.6.6 1 1.3 1 2.1V16h6v-.4c0-.8.4-1.5 1-2.1A6 6 0 0 0 12 3z'],
  star: ['M12 3l2.7 5.5 6 .9-4.3 4.2 1 6L12 17l-5.4 2.6 1-6L3.3 9.4l6-.9z'],
  brain: ['M9.5 4a2.5 2.5 0 0 0-2.5 2.5 2.5 2.5 0 0 0-1 4.8A2.5 2.5 0 0 0 7 16a2.5 2.5 0 0 0 5 .5V5.5A1.5 1.5 0 0 0 10.5 4z', 'M14.5 4a2.5 2.5 0 0 1 2.5 2.5 2.5 2.5 0 0 1 1 4.8A2.5 2.5 0 0 1 17 16a2.5 2.5 0 0 1-5 .5'],
  virus: ['M12 2v3', 'M12 19v3', 'M2 12h3', 'M19 12h3', 'm5 5 2 2', 'm17 17 2 2', 'm19 5-2 2', 'm7 17-2 2'],
  clipboard: ['M9 4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1H9z', 'M9 11h6', 'M9 15h4'],
  smile: ['M8 14s1.5 2 4 2 4-2 4-2', 'M9 9h.01', 'M15 9h.01'],
  ai: ['M12 3l1.4 4.1L17.5 8l-3.6 1.4L12 13l-1.9-3.6L6.5 8l4.1-.9z', 'M18.5 14l.8 2.3 2.2.8-2.2.8-.8 2.3-.8-2.3-2.2-.8 2.2-.8z', 'M5 15l.6 1.6L7 17l-1.4.4L5 19l-.6-1.6L3 17l1.4-.4z'],
  chart: ['M8 16v-4', 'M12 16V8', 'M16 16v-6'],
  trendUp: ['M3 17l6-6 4 4 7-7', 'M17 7h4v4'],
  trendDown: ['M3 7l6 6 4-4 7 7', 'M17 17h4v-4'],
  triangle: ['M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z', 'M12 9v4', 'M12 17h.01'],
  checklist: ['M3 5h2l1 1 2-2', 'M3 12h2l1 1 2-2', 'M3 19h2l1 1 2-2', 'M12 5h9', 'M12 12h9', 'M12 19h9'],
  cell: ['M12 3v3', 'M12 18v3', 'M3 12h3', 'M18 12h3'],
  gut: ['M6 3v5a4 4 0 0 0 4 4h2a3 3 0 0 1 0 6H9', 'M6 3H4', 'M6 3h2'],
  bluetooth: ['m7 7 10 10-5 5V2l5 5L7 17'],
  watch: ['M9 2h6l1 5', 'M15 22H9l-1-5'],
  plus: ['M12 5v14', 'M5 12h14'],
  trash: ['M3 6h18', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6'],
  settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-2.82 1.17V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 8 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 3.6 14H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 8a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 3.6V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 2.4 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 20.4 9H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'],
  sun: ['M12 1v2', 'M12 21v2', 'M4.2 4.2l1.4 1.4', 'M18.4 18.4l1.4 1.4', 'M1 12h2', 'M21 12h2', 'M4.2 19.8l1.4-1.4', 'M18.4 5.6l1.4-1.4'],
  play: ['M6 4l14 8-14 8z'],
  stop: [],
  camera: ['M14.5 4h-5L7.5 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.5z'],
  lock: ['M7 11V7a5 5 0 0 1 10 0v4'],
  eye: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z'],
  // Struck-through eye: the lid is drawn as two arcs broken by the slash rather
  // than one arc under it, so the glyph reads as "off" at 16pt.
  eyeOff: ['M3 3l18 18', 'M10.6 5.3A9 9 0 0 1 21 12a17 17 0 0 1-2.2 2.9', 'M6.6 6.7A16 16 0 0 0 3 12a9 9 0 0 0 12.6 4.6'],
  minimize: ['M8 3v3a2 2 0 0 1-2 2H3', 'M21 8h-3a2 2 0 0 1-2-2V3', 'M3 16h3a2 2 0 0 1 2 2v3', 'M16 21v-3a2 2 0 0 1 2-2h3'],
  bell: ['M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9', 'M13.7 21a2 2 0 0 1-3.4 0'],
  clock: ['M12 7v5l3.5 2'],
  calendar: ['M3 10h18', 'M8 3v4', 'M16 3v4'],
  dots: [],
};

// Icons that need extra <circle>/<rect> elements beyond the path list.
const EXTRAS: Partial<Record<IconName, React.ReactNode>> = {};

export function Icon({ name, size = 22, color = '#000', strokeWidth = 1.9, filled = false }: {
  name: IconName; size?: number; color?: string; strokeWidth?: number;
  /** Draw the glyph SOLID in `color` rather than as an outline. Only meaningful
   *  for a closed shape (a star, a heart); an open path like `chevron` thickens
   *  into a blob, so this is opt-in per call site rather than a per-icon fact. */
  filled?: boolean;
}) {
  const common = { stroke: color, strokeWidth, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, fill: filled ? color : ('none' as const) };
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      {name === 'bike' && (<><Circle cx={18.5} cy={17.5} r={3.5} {...common} /><Circle cx={5.5} cy={17.5} r={3.5} {...common} /><Circle cx={15} cy={5} r={1} {...common} /></>)}
      {name === 'gut' && <Circle cx={8} cy={20} r={1} {...common} />}
      {name === 'target' && (<><Circle cx={12} cy={12} r={9} {...common} /><Circle cx={12} cy={12} r={4} {...common} /></>)}
      {name === 'gauge' && null}
      {name === 'info' && <Circle cx={12} cy={12} r={10} {...common} />}
      {name === 'clock' && <Circle cx={12} cy={12} r={9} {...common} />}
      {name === 'eye' && <Circle cx={12} cy={12} r={3} {...common} />}
      {name === 'standing' && <Circle cx={12} cy={4} r={1.5} {...common} />}
      {name === 'stairs' && <Circle cx={11} cy={4} r={1.6} {...common} />}
      {name === 'legsUp' && <Circle cx={12} cy={12} r={9} {...common} />}
      {name === 'user' && <Circle cx={12} cy={8} r={4} {...common} />}
      {name === 'smile' && <Circle cx={12} cy={12} r={9} {...common} />}
      {name === 'alert' && <Circle cx={12} cy={12} r={9} {...common} />}
      {name === 'search' && <Circle cx={11} cy={11} r={7} {...common} />}
      {name === 'virus' && (<><Circle cx={12} cy={12} r={5} {...common} /></>)}
      {name === 'cell' && (<><Circle cx={12} cy={12} r={9} {...common} /><Circle cx={12} cy={12} r={3} {...common} /></>)}
      {name === 'clipboard' && <Rect x={5} y={4} width={14} height={17} rx={2} {...common} />}
      {name === 'chart' && <Rect x={3} y={3} width={18} height={18} rx={2} {...common} />}
      {name === 'watch' && <Rect x={7} y={7} width={10} height={10} rx={2} {...common} />}
      {name === 'stop' && <Rect x={6} y={6} width={12} height={12} rx={2} {...common} />}
      {name === 'camera' && <Circle cx={12} cy={13} r={3.5} {...common} />}
      {name === 'calendar' && <Rect x={3} y={5} width={18} height={16} rx={3} {...common} />}
      {/* Overflow dots: filled, so they read as a control rather than as three tiny outlined rings. */}
      {name === 'dots' && (<>{[5, 12, 19].map((cx) => <Circle key={cx} cx={cx} cy={12} r={1.9} fill={color} stroke="none" />)}</>)}
      {name === 'stethoscope' && <Circle cx={20} cy={10} r={2} {...common} />}
      {name === 'lock' && <Rect x={3.5} y={11} width={17} height={10} rx={2.5} {...common} />}
      {/* The shaker's pour holes: filled, scaled with the stroke. */}
      {name === 'salt' && (<>{[[10.3, 7.4], [13.7, 7.4], [12, 5.6]].map(([cx, cy]) => <Circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={strokeWidth * 0.42} fill={color} stroke="none" />)}</>)}
      {EXTRAS[name]}
      {P[name].map((d, i) => (<Path key={i} d={d} {...common} />))}
    </Svg>
  );
}

/** The Autonomic brand mark (logo.svg). `size` sets the height; width keeps aspect. */
const BRAND_W = 651.59;
const BRAND_H = 348.34;
const BRAND_D = 'M293.47,286.32c-4.46,4.22-10.3,6.66-16.35,5.93-3.48-.42-7.26-1.31-9.97-3.53-6.53-5.36-9.98-11.85-12.82-19.66l-6-16.52c-.7-1.92-2.25-5.38-4.84-4.46-1.75.62-3.73,3.12-4.77,4.6l-5.63,7.99-8.79,11.7c-6.3,8.39-19.54,18.71-29.89,17.9l-6.48-.51c-4.3-.34-8.27-3.21-11.33-5.88-4.21-3.67-6.39-7.98-8.81-12.83l-4.65-9.3c-1.86-.98-4.91-.41-6.58.79l-11.95,8.61c-11.19,8.06-20.99,12.9-35,14.63l-6.23.77-5.72.73-50.4-.09-15.68-.47-20.32-.53c-2.75-.07-5.85-.24-8.17-1.27-3.37-1.5-3.85-5.08-2.13-7.9,1.21-2,3.01-3.46,5.6-3.46h13.32s4.57.6,4.57.6l55.95-.21,14.35-1.23c5.96-.51,11.84-1.12,17.4-2.99l4.92-1.65c11.1-3.73,24.06-16.18,34.12-21.26,9.88-4.99,20.87-2.07,25.91,6.9l2.34,4.16,5.51,10.59c2.24,4.3,7.95,4.99,12.13,2.7,3.35-1.83,6.32-3.88,8.78-6.75l5.99-7.01,3.95-5.09,12.8-19.17,2.97-3.97,6.79-6.82,4.56-2.18c5.89-.5,8.8-.13,13.21,3.5,8.2,6.75,12.49,25.08,15.25,36.25,1.65,6.66,5.03,14.66,10.94,11.97,4.15-1.89,7.02-5.33,9.62-8.93,1.04-1.44,1.98-2.59,1.72-4.52l-.97-7.06-.52-20.66-.02-15.07.34-20.7.7-10.1.48-14.85,1.01-13.58.93-13.45.44-7.08.81-6.52.48-7.94.46-5.02,1.1-9.46.87-6.06.5-5.32.99-6.07.98-6,.91-6.06,1.12-7.9.99-5.45.97-4.47,1.6-7.2,3.86-15.93,4.45-13.28c2.78-8.29,7.98-18.87,15.74-22.18,6.82-2.91,13.44.51,17.2,6.76,4.18,6.95,5.75,14.56,6.84,22.61l.74,5.46.96,7.09c.33,2.47.93,4.86.7,7.51l.78,6.13.09,40.23c-1.6,3.22-.27,6.95-1.11,10.94-.38,1.81-.51,3.32-.69,5.19l-.67,7.02-.86,8.01c-1.34,12.47-4.03,24.36-6.98,36.41l-1.99,8.13-8.3,28.62-1.62,5-2.25,6.61-5.84,16.21c-3.42,9.48-7.34,18.46-12.08,27.49,1.16,4.87.89,9.58,1.39,14.43l.89,8.58,1.25,10.11c.76,6.11,2.72,11.62,5.35,17.09.35.73,2.22,1.51,2.97,1.36,3.63-.71,9.23-17.56,11.32-24.06l6.22-19.27,5.97-17.98,5.54-14.95,4.3-10.81,4.55-9.88,6.71-11.28c3.05-5.13,7.8-8.51,13.27-11.33,3.31-1.71,7.88-2.26,11.65-1.7,6.23.92,10.87,4.71,14.24,9.71,2.36,3.5,4.65,6.91,6.17,10.81l1.94,4.98,1.81,4.64,8.79,23.3c1.77,4.69,4.09,8.59,6.75,12.81,6.76,10.74,17.04,17.91,29.79,19.74l5.84,1.14,8.4.27,12.02.02,20.52-.19,8.8-.86,27.18-.12,3.03-.55,65.39.02,4.04.57,21.32.18c2.42.02,5.42,1.81,6.8,3.64.71.94.79,3.86.16,4.87-.89,1.42-2.77,2.9-4.38,3.69l-74.53.21-11.11.57-15.21.37-3.97.38-6.05.28-10.98.54-14.54.9-16.98,1.06-18.39.04-7.07-.76-5.76-.69c-9.49-1.13-18.19-4.82-25.74-11.03-3.25-2.67-6.83-5.62-9.1-9.07l-7.4-11.25-2.05-3.94-7.48-17.02c-3.37-7.65-7.91-26.07-15.83-26.17-8.6-.11-17.85,28.2-21.04,38.31l-5.52,17.47-10.52,33.47c-3.48,11.07-7.3,21.61-12.57,31.87l-3.44,6.07c-2.12,3.74-5.09,6.55-8.54,9-12.68,8.97-23.82-10.25-28.29-22.86-4.12-11.94-7.02-23.82-9.05-36.26l-.73-1.19c-.17-.27-.83.21-1.44.6ZM315.85,206.67l5.3-15.42,4.79-15.32,4.93-15.94,5.86-22.99,1.07-4.89.88-4.51,1.19-6.4.94-5.06.92-5.14,1.02-5.96.88-6.57.79-9.5.5-5.52.09-13-.13-17.49-.75-8.93-.97-7.5-.95-5.55-1.04-4.78-2.48-9.47c-2.84,5.64-4.55,11.49-5.89,17.67l-2.03,9.33-.94,5.18-.92,5.57-.75,5.04-1.01,7.97-1.26,11.96-.87,6.1-.44,6.26-.78,7.19-.65,4.65-.54,9.73c-.13,2.28-.51,4.25-.72,6.6l-.69,7.5-.79,12.97-1.04,13.05-.77,10.45-.9,12.05-1.03,14.41-.39,6.09-.44,10.18Z';

/** Rendered width of a BrandMark at a given height (its `size` prop). */
export const brandMarkWidth = (size: number): number => (size * BRAND_W) / BRAND_H;

export function BrandMark({ size = 34, color = ACCENT_MARK }: { size?: number; color?: string }) {
  const width = (size * BRAND_W) / BRAND_H;
  return (
    <Svg width={width} height={size} viewBox={`0 0 ${BRAND_W} ${BRAND_H}`}>
      <Path d={BRAND_D} fill={color} />
    </Svg>
  );
}
const ACCENT_MARK = '#e03127';
