/** Puts the data of one person into the built page. A name in the data must never end the script it stands in. */
export const fillPage = (page, data) => page.replace('__DATA__', () => JSON.stringify(data).replaceAll('<', '\\u003c'))
