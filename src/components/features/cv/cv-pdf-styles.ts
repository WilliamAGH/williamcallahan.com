import { StyleSheet } from "@react-pdf/renderer";
import { resolveCvPdfFontFamily } from "./cv-pdf-fonts";

export const styles = StyleSheet.create({
  page: {
    fontFamily: resolveCvPdfFontFamily(),
    fontSize: 10,
    lineHeight: 1.45,
    color: "#1f2937", // zinc-800
    paddingHorizontal: 36,
    paddingVertical: 8,
    paddingTop: 28,
    backgroundColor: "#ffffff",
  },
  header: {
    marginBottom: 8,
  },
  name: {
    fontSize: 20,
    fontWeight: 600,
    color: "#0f172a", // zinc-900
  },
  subtitle: {
    marginTop: 8,
    fontSize: 8,
    letterSpacing: 2,
    textTransform: "uppercase",
    color: "#6b7280", // zinc-500
  },
  contactList: {
    marginTop: 2,
    flexDirection: "column",
  },
  contactRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    marginBottom: 2,
  },
  contactRowLast: {
    marginBottom: 0,
  },
  contactItem: {
    flexDirection: "row",
    alignItems: "center",
    marginRight: 12,
    marginBottom: 2,
    color: "#6b7280",
  },
  contactIcon: {
    width: 10,
    height: 10,
    marginRight: 4,
  },
  contactLink: {
    color: "#1f2937",
    textDecoration: "none",
  },
  /**
   * Base wrapper for major CV sections. Apply spacing with sectionSpacing or firstSection.
   */
  section: {},
  /**
   * Default spacing applied to all sections except the first.
   */
  sectionSpacing: {
    marginTop: 24,
  },
  /**
   * Tighten the spacing directly below the header without impacting later sections.
   */
  firstSection: {
    marginTop: 10,
  },
  sectionTitle: {
    fontSize: 8,
    fontWeight: 600,
    letterSpacing: 2,
    textTransform: "uppercase",
    color: "#6b7280",
  },
  paragraph: {
    marginTop: 8,
    color: "#1f2937",
  },
  cardGrid: {
    marginTop: 12,
    display: "flex",
    flexDirection: "row",
    flexWrap: "wrap",
  },
  qualificationCard: {
    borderWidth: 1,
    borderColor: "#d4d4d8",
    borderRadius: 4,
    padding: 10,
    width: "48%",
    backgroundColor: "#fafafa",
    marginBottom: 10,
  },
  qualificationTitle: {
    fontSize: 10,
    fontWeight: 600,
    color: "#0f172a",
  },
  qualificationMeta: {
    marginTop: 6,
    fontSize: 8,
    letterSpacing: 1.5,
    textTransform: "uppercase",
    color: "#6b7280",
  },
  experienceItem: {
    marginTop: 12,
    borderBottomWidth: 0.5,
    borderBottomColor: "#e4e4e7",
    paddingBottom: 12,
  },
  experienceHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
  },
  experienceCompany: {
    fontSize: 11,
    fontWeight: 600,
    color: "#0f172a",
  },
  experiencePeriod: {
    fontSize: 9,
    color: "#6b7280",
  },
  experienceMeta: {
    marginTop: 4,
  },
  experienceMetaHeadline: {
    fontSize: 9,
    color: "#6b7280",
  },
  experienceMetaSecondary: {
    marginTop: 2,
    flexDirection: "row",
    flexWrap: "wrap",
    fontSize: 9,
    color: "#6b7280",
  },
  experienceMetaSecondarySegment: {
    flexDirection: "row",
    alignItems: "baseline",
    marginRight: 8,
  },
  experienceMetaSecondarySeparator: {
    marginRight: 6,
    color: "#9ca3af",
  },
  experienceMetaSecondaryText: {
    fontSize: 9,
    color: "#6b7280",
  },
  experienceMetaSecondaryLink: {
    fontSize: 9,
    color: "#1f2937",
    textDecoration: "none",
  },
  bulletList: {
    marginTop: 6,
    paddingLeft: 12,
    color: "#334155",
  },
  bulletItem: {
    flexDirection: "row",
    marginBottom: 2,
  },
  bulletMarker: {
    marginRight: 4,
  },
  projectCard: {
    marginTop: 12,
    paddingLeft: 6,
    borderLeftWidth: 1,
    borderLeftColor: "#d4d4d8",
  },
  projectHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  projectName: {
    fontSize: 11,
    fontWeight: 600,
    color: "#0f172a",
  },
  tagList: {
    marginTop: 6,
    flexDirection: "row",
    flexWrap: "wrap",
    fontSize: 7,
    letterSpacing: 1.5,
    textTransform: "uppercase",
    color: "#6b7280",
  },
  tagBadge: {
    borderWidth: 1,
    borderColor: "#d4d4d8",
    borderRadius: 3,
    paddingHorizontal: 4,
    paddingTop: 1,
    paddingBottom: 1,
    marginRight: 4,
    marginBottom: 4,
  },
  tagBadgeText: {
    fontSize: 7,
  },
  educationItem: {
    marginTop: 10,
  },
  educationHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    fontSize: 10,
    fontWeight: 600,
    color: "#0f172a",
  },
  educationDegree: {
    marginTop: 2,
    fontSize: 9,
    color: "#334155",
  },
  educationLocation: {
    marginTop: 2,
    fontSize: 8,
    letterSpacing: 1.5,
    textTransform: "uppercase",
    color: "#6b7280",
  },
  courseGroup: {
    marginTop: 10,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: "#d4d4d8",
    borderRadius: 4,
    padding: 10,
  },
  courseHeader: {
    fontSize: 10,
    fontWeight: 600,
    color: "#0f172a",
  },
  courseRow: {
    marginTop: 4,
    flexDirection: "row",
    justifyContent: "space-between",
    fontSize: 8,
    color: "#334155",
  },
  certificationItem: {
    marginTop: 8,
  },
  certificationName: {
    fontSize: 10,
    fontWeight: 600,
    color: "#0f172a",
  },
  certificationMeta: {
    marginTop: 2,
    flexDirection: "row",
    fontSize: 8,
    letterSpacing: 1.5,
    textTransform: "uppercase",
    color: "#6b7280",
  },
  focusCard: {
    marginTop: 10,
    borderWidth: 1,
    borderColor: "#d4d4d8",
    borderRadius: 4,
    padding: 10,
  },
  focusTitle: {
    fontSize: 10,
    fontWeight: 600,
    color: "#0f172a",
  },
  footer: {
    marginTop: 24,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: "#d4d4d8",
    fontSize: 8,
    letterSpacing: 1.5,
    textTransform: "uppercase",
    color: "#6b7280",
  },
});
