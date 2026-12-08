/**
 * The default template for what goes between an article note's markers.
 * Rendered with Nunjucks; article text only ever arrives as a value
 * (`content`, `highlights`), never as template source, so "{{ … }}" inside an
 * article is printed, not run.
 */
export const DEFAULT_ARTICLE_TEMPLATE = `{% if author %}**Author:** {{ author }}
{% endif %}**Source:** [{{ title }}]({{ url }})
{% if tags | obsidian_tags %}{{ tags | obsidian_tags }}
{% endif %}
{%- if highlights.length and not highlights_elsewhere %}
## Highlights

{% for highlight in highlights %}{{ highlight.content | blockquote }}
{%- if highlight.note %}

**Note:** {{ highlight.note }}
{%- endif %}

{% endfor %}
{%- endif %}
## Article

{% if pdf %}![[{{ pdf }}]]
{% endif %}{{ content }}`;

/**
 * Omnivore templates were Mustache, where {{{content}}} means "unescaped".
 * Nunjucks rejects triple braces; output is never escaped here anyway.
 */
export function normalizeTemplate(template: string): string {
	return template.replace(/\{\{\{\s*([^{}]+?)\s*\}\}\}/g, '{{ $1 }}');
}
