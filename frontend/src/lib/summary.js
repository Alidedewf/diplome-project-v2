// Есть ли в сводке отзывов что показать (2.6.1)
export const hasSummary = (summary) => Boolean(summary && (summary.overall || summary.aspects?.length || summary.info?.length))
