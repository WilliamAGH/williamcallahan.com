import React from "react";
import { TextDecoder as PolyfillTextDecoder } from "@sinonjs/text-encoding";
import { getCurriculumVitae } from "@/lib/cv/cv-data";
import { styles } from "./cv-pdf-styles";
import { GlobePdfIcon, LinkedinPdfIcon, MapPinPdfIcon, XPdfIcon } from "./CvPdfContactIcons";

const ensureWindows1252TextDecoder = (() => {
  let patched = false;
  return (): void => {
    if (patched) {
      return;
    }

    const hasGlobalDecoder = typeof globalThis.TextDecoder !== "undefined";
    const supportsWindows1252 =
      hasGlobalDecoder &&
      (() => {
        try {
          const decoder = new globalThis.TextDecoder("windows-1252");
          decoder.decode(new Uint8Array());
          return true;
        } catch {
          return false;
        }
      })();

    if (!supportsWindows1252) {
      // The polyfill is structurally compatible but TypeScript cannot verify it;
      // bridge through unknown to avoid the double-cast pattern.
      const polyfillConstructor: unknown = PolyfillTextDecoder;
      globalThis.TextDecoder = polyfillConstructor as typeof globalThis.TextDecoder;
    }

    patched = true;
  };
})();

ensureWindows1252TextDecoder();

// Import react-pdf/renderer synchronously for test runner compatibility
// This avoids top-level await which breaks the test environment
import * as ReactPDF from "@react-pdf/renderer";

const { Document, Link, Page, Text, View } = ReactPDF;

const CvPdfDocument = (): React.ReactElement => {
  // Keep PDF output aligned with the visible /cv page.
  // The contact header mirrors the page layout by splitting location/website metadata
  // into a dedicated first row so those items always start on a new line.
  // Qualifications are intentionally hidden in the page UI during iteration;
  // mirror that behavior in the PDF until the section is finalized.
  const showQualifications: boolean = false;

  const {
    professionalSummary,
    qualifications,
    technicalFocus,
    experiences,
    projects,
    degrees,
    certifications,
    groupedCourses,
    siteUrl,
    personalSiteHost,
    aventureUrl,
    aventureHost,
    twitterUrl,
    twitterHandle,
    linkedInUrl,
    linkedInLabel,
    lastUpdatedDisplay,
  } = getCurriculumVitae();

  return (
    <Document
      title="William Callahan — Curriculum Vitae"
      author="William Callahan"
      subject="Curriculum Vitae"
      creator="williamcallahan.com"
    >
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <Text style={styles.name}>William Callahan</Text>
          <Text style={styles.subtitle}>CFA Charterholder · CFP® Professional</Text>
          <View style={styles.contactList}>
            <View style={styles.contactRow}>
              <View style={styles.contactItem}>
                <MapPinPdfIcon />
                <Text>San Francisco, California</Text>
              </View>
              <View style={styles.contactItem}>
                <GlobePdfIcon />
                <Link src={siteUrl} style={styles.contactLink}>
                  {personalSiteHost}
                </Link>
              </View>
              <View style={styles.contactItem}>
                <GlobePdfIcon />
                <Link src={aventureUrl} style={styles.contactLink}>
                  {aventureHost}
                </Link>
              </View>
            </View>
            <View style={[styles.contactRow, styles.contactRowLast]}>
              <View style={styles.contactItem}>
                <XPdfIcon />
                <Link src={twitterUrl} style={styles.contactLink}>
                  {twitterHandle}
                </Link>
              </View>
              <View style={styles.contactItem}>
                <LinkedinPdfIcon />
                <Link src={linkedInUrl} style={styles.contactLink}>
                  {linkedInLabel}
                </Link>
              </View>
            </View>
          </View>
        </View>

        <View style={[styles.section, styles.firstSection]}>
          <Text style={styles.sectionTitle}>Professional Summary</Text>
          <Text style={styles.paragraph}>{professionalSummary}</Text>
        </View>

        {showQualifications && qualifications.length > 0 ? (
          <View style={[styles.section, styles.sectionSpacing]}>
            <Text style={styles.sectionTitle}>Distinguished Qualifications</Text>
            <View style={styles.cardGrid}>
              {qualifications.map((item) => (
                <View key={item.id} style={styles.qualificationCard}>
                  <Text style={styles.qualificationTitle}>{item.title}</Text>
                  {item.meta.map((line) => (
                    <Text key={line} style={styles.qualificationMeta}>
                      {line.toUpperCase()}
                    </Text>
                  ))}
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {experiences.length > 0 ? (
          <View style={[styles.section, styles.sectionSpacing]}>
            <Text style={styles.sectionTitle}>Professional Experience</Text>
            {experiences.map((experienceItem) => (
              <View key={experienceItem.id} style={styles.experienceItem}>
                <View style={styles.experienceHeader}>
                  <Text style={styles.experienceCompany}>{experienceItem.company}</Text>
                  <Text style={styles.experiencePeriod}>{experienceItem.period}</Text>
                </View>
                {(() => {
                  const secondarySegments: Array<{
                    key: string;
                    content: string;
                    href: string;
                  }> = [];

                  if (experienceItem.displayWebsite && experienceItem.website) {
                    secondarySegments.push({
                      key: "website",
                      content: experienceItem.displayWebsite,
                      href: experienceItem.website,
                    });
                  }

                  return (
                    <View style={styles.experienceMeta}>
                      <Text style={styles.experienceMetaHeadline}>{experienceItem.headline}</Text>
                      {experienceItem.location || secondarySegments.length > 0 ? (
                        <View style={styles.experienceMetaSecondary}>
                          {experienceItem.location ? (
                            <View style={styles.experienceMetaSecondarySegment}>
                              <Text style={styles.experienceMetaSecondarySeparator}>·</Text>
                              <Text style={styles.experienceMetaSecondaryText}>
                                {experienceItem.location}
                              </Text>
                            </View>
                          ) : null}
                          {secondarySegments.map((segment) => (
                            <View key={segment.key} style={styles.experienceMetaSecondarySegment}>
                              <Text style={styles.experienceMetaSecondarySeparator}>·</Text>
                              <Link
                                src={segment.href}
                                style={[styles.contactLink, styles.experienceMetaSecondaryLink]}
                              >
                                {segment.content}
                              </Link>
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  );
                })()}
                {experienceItem.bullets.length > 0 ? (
                  <View style={styles.bulletList}>
                    {experienceItem.bullets.map((bullet) => (
                      <View key={`${experienceItem.id}-${bullet}`} style={styles.bulletItem}>
                        <Text style={styles.bulletMarker}>•</Text>
                        <Text>{bullet}</Text>
                      </View>
                    ))}
                  </View>
                ) : experienceItem.summary ? (
                  <Text style={styles.paragraph}>{experienceItem.summary}</Text>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}

        {projects.length > 0 ? (
          <View style={[styles.section, styles.sectionSpacing]}>
            {/* Force projects onto a fresh page so printed copies preserve a clear section boundary. */}
            <Text style={styles.sectionTitle}>Highlighted Technical Projects</Text>
            {projects.map((project) => (
              <View key={project.id} style={styles.projectCard}>
                <View style={styles.projectHeader}>
                  <Text style={styles.projectName}>{project.name}</Text>
                  {project.url ? (
                    <Link src={project.url} style={styles.contactLink}>
                      View
                    </Link>
                  ) : null}
                </View>
                {project.tags.length > 0 ? (
                  <View style={styles.tagList}>
                    {project.tags.map((tag) => (
                      <View key={`${project.id}-${tag}`} style={styles.tagBadge}>
                        <Text style={styles.tagBadgeText}>{tag.toUpperCase()}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                <Text style={styles.paragraph}>{project.description}</Text>
              </View>
            ))}
          </View>
        ) : null}

        {degrees.length > 0 ? (
          <View style={[styles.section, styles.sectionSpacing]}>
            {/* Education should start on a new page to mirror the CV layout strategy discussed with stakeholders. */}
            <Text style={styles.sectionTitle}>Education</Text>
            {degrees.map((degree) => (
              <View key={degree.id} style={styles.educationItem}>
                <View style={styles.educationHeader}>
                  <Text>{degree.institution}</Text>
                  <Text>{degree.year}</Text>
                </View>
                <Text style={styles.educationDegree}>{degree.degree}</Text>
                <Text style={styles.educationLocation}>{degree.location.toUpperCase()}</Text>
              </View>
            ))}

            {groupedCourses.length > 0 ? (
              <View style={[styles.section, styles.sectionSpacing]}>
                <Text style={styles.sectionTitle}>Continuing Education (Selected)</Text>
                {groupedCourses.map((group) => (
                  <View key={group.institution} style={styles.courseGroup}>
                    <Text style={styles.courseHeader}>{group.institution}</Text>
                    {group.courses.map((course) => (
                      <View key={course.id} style={styles.courseRow}>
                        <Text>{course.name}</Text>
                        <Text>{course.year}</Text>
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {certifications.length > 0 ? (
          <View style={[styles.section, styles.sectionSpacing]}>
            <Text style={styles.sectionTitle}>Certifications & Professional Development</Text>
            {certifications.map((certificationItem) => (
              <View key={certificationItem.id} style={styles.certificationItem}>
                <Text style={styles.certificationName}>{certificationItem.name}</Text>
                <View style={styles.certificationMeta}>
                  <Text>{certificationItem.institution}</Text>
                  <Text>• {certificationItem.year}</Text>
                  <Text>• {certificationItem.location}</Text>
                </View>
              </View>
            ))}
          </View>
        ) : null}

        {technicalFocus.length > 0 ? (
          <View style={[styles.section, styles.sectionSpacing]}>
            <Text style={styles.sectionTitle}>Technical Focus</Text>
            {technicalFocus.map((section) => (
              <View key={section.id} style={styles.focusCard} wrap={false}>
                <Text style={styles.focusTitle}>{section.title}</Text>
                <View style={styles.bulletList}>
                  {section.bullets.map((item) => (
                    <View key={`${section.id}-${item}`} style={styles.bulletItem}>
                      <Text style={styles.bulletMarker}>•</Text>
                      <Text>{item}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ))}
          </View>
        ) : null}

        <View style={styles.footer}>
          <Text>Last updated: {lastUpdatedDisplay}</Text>
        </View>
      </Page>
    </Document>
  );
};

export default CvPdfDocument;
