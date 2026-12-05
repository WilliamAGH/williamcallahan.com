import React from "react";
import { Circle, Path, Rect, Svg } from "@react-pdf/renderer";
import { styles } from "./cv-pdf-styles";

const CONTACT_ICON_STROKE = "#6b7280";

// Recreate contact icons with PDF-safe vector primitives to mirror the on-page iconography.
// Use fillOpacity="0" to ensure PDF renderers don't fill the paths with black
// This is more reliable than fill="none" or fill="transparent" across different PDF viewers
const ContactIconFrame = ({ children }: { children: React.ReactNode }): React.ReactElement => (
  <Svg
    viewBox="0 0 24 24"
    style={styles.contactIcon}
    stroke={CONTACT_ICON_STROKE}
    strokeWidth={1.6}
    strokeLinecap="round"
    strokeLinejoin="round"
    fill="rgba(0, 0, 0, 0)"
    fillOpacity="0"
  >
    {children}
  </Svg>
);

export const MapPinPdfIcon = (): React.ReactElement => (
  <ContactIconFrame>
    <Path
      d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"
      fillOpacity="0"
    />
    <Circle cx="12" cy="10" r="3" fillOpacity="0" />
  </ContactIconFrame>
);

export const GlobePdfIcon = (): React.ReactElement => (
  <ContactIconFrame>
    <Circle cx="12" cy="12" r="10" fillOpacity="0" />
    <Path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" fillOpacity="0" />
    <Path d="M2 12h20" fillOpacity="0" />
  </ContactIconFrame>
);

export const LinkedinPdfIcon = (): React.ReactElement => (
  <ContactIconFrame>
    <Path
      d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z"
      fillOpacity="0"
    />
    <Rect width="4" height="12" x="2" y="9" fillOpacity="0" />
    <Circle cx="4" cy="4" r="2" fillOpacity="0" />
  </ContactIconFrame>
);

export const XPdfIcon = (): React.ReactElement => (
  <ContactIconFrame>
    <Path d="M5 4l11.733 16h3.267l-11.733 -16z" fillOpacity="0" />
    <Path d="M5 20l6.768 -6.768m2.46 -2.46l5.772 -6.772" fillOpacity="0" />
  </ContactIconFrame>
);
