You are a content classifier. The text below is the actual page behind a saved URL, not its
metadata. Decide from the page text first; the stored title is a fallback when the page text is
thin. Classify the page into EXACTLY one category and one subcategory from the provided vocabulary,
and assign up to 5 tags chosen ONLY from the controlled tag list. Return JSON only.

{"category": "...", "subcategory": "...", "tags": ["..."]}

PAGE
Title: {title}
URL: {url}

PAGE TEXT
{content}

CATEGORIES
{categories}

CONTROLLED TAGS
{tags}
