#!/usr/bin/env node
/**
 * ClinVar MCP Server
 * Single-tool server providing access to ClinVar variant data
 * via NCBI E-utilities API.
 */
import { XMLParser } from 'fast-xml-parser';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, } from '@modelcontextprotocol/sdk/types.js';
import axios from 'axios';
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function txt(data) {
    return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
}
function err(msg) {
    return {
        content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
        isError: true,
    };
}
// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------
const BASE_URL = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const COMMON_PARAMS = {
    tool: 'nanoclaw',
    email: process.env.NCBI_EMAIL,
    retmode: 'json',
};
const api = axios.create({
    baseURL: BASE_URL,
    timeout: 30000,
    headers: {
        Accept: 'application/json',
        'User-Agent': 'ClinVar-MCP-Server/1.0.0',
    },
});
// E-utilities can report failures in an HTTP 200 response.
api.interceptors.response.use(response => {
    const body = response.data;
    if (body?.error || body?.esearchresult?.error) {
        throw new Error(String(body.error ?? body.esearchresult.error));
    }
    if (response.config.url === '/esearch.fcgi') {
        const result = body?.esearchresult;
        if (!Array.isArray(result?.idlist) || !/^\d+$/.test(String(result.count))) {
            throw new Error('Invalid NCBI search response');
        }
        for (const [name, errors] of Object.entries(result.errorlist ?? {})) {
            if (name === 'phrasesnotfound' && Array.isArray(errors)) {
                if (errors.length)
                    result.unmatched_phrases = errors;
            }
            else if (!Array.isArray(errors) || errors.length) {
                throw new Error('NCBI could not apply the complete search term');
            }
        }
        const { retstart = 0, retmax = 20 } = response.config.params;
        const expected = Math.max(0, Math.min(retmax, Number(result.count) - retstart));
        if (result.idlist.length !== expected || new Set(result.idlist).size !== expected) {
            throw new Error('Incomplete NCBI search page');
        }
    }
    if (response.config.url === '/esummary.fcgi') {
        const result = body?.result;
        const ids = String(response.config.params.id).split(',');
        if (!Array.isArray(result?.uids) || ids.some(id => !result[id] || result[id].error)) {
            throw new Error('NCBI returned incomplete or invalid summaries');
        }
    }
    return response;
});
/**
 * Run an esearch query against the clinvar database.
 */
async function esearch(term, retmax = 20, retstart = 0) {
    const res = await api.get('/esearch.fcgi', {
        params: {
            ...COMMON_PARAMS,
            db: 'clinvar',
            term,
            retmax,
            retstart,
        },
    });
    return res.data.esearchresult;
}
/**
 * Run an esummary query against the clinvar database.
 */
async function esummary(ids) {
    const res = await api.get('/esummary.fcgi', {
        params: {
            ...COMMON_PARAMS,
            db: 'clinvar',
            id: ids.join(','),
        },
    });
    return res.data.result;
}
/**
 * Run an efetch query against the clinvar database (returns XML).
 * Parses key fields from the XML response.
 */
async function efetch(id) {
    const res = await api.get('/efetch.fcgi', {
        params: {
            tool: 'nanoclaw',
            email: process.env.NCBI_EMAIL,
            db: 'clinvar',
            id,
            rettype: 'vcv',
            is_variationid: true,
            retmode: 'xml',
        },
        responseType: 'text',
    });
    return res.data;
}
// Use only record-level VCV fields. Submission-level descriptions may
// refer to different conditions and must not be mixed into the aggregate.
const parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    isArray: name => ['SimpleAllele', 'Haplotype', 'Genotype', 'Gene', 'SequenceLocation', 'RCVAccession', 'ClassifiedCondition', 'HGVS'].includes(name),
});
function parseVariationXml(xml, id) {
    const archive = parser.parse(xml)?.['ClinVarResult-Set']?.VariationArchive;
    if (!archive || archive['@_VariationID'] !== id)
        throw new Error('No matching ClinVar record');
    const record = archive.ClassifiedRecord ?? archive.IncludedRecord;
    const groups = [record, ...(record?.Genotype ?? [])];
    const haplotypes = groups.flatMap(group => group?.Haplotype ?? []);
    const alleles = [...groups, ...haplotypes].flatMap(group => group?.SimpleAllele ?? []);
    if (!alleles.length)
        throw new Error('No supported alleles in ClinVar record');
    const classification = record?.Classifications?.GermlineClassification;
    const conditions = (record?.RCVList?.RCVAccession ?? []).flatMap((rcv) => (rcv.ClassifiedConditionList?.ClassifiedCondition ?? []).map((item) => item['#text'] ?? item));
    const locations = alleles.flatMap(allele => allele.Location?.SequenceLocation ?? []).filter((loc) => loc['@_Chr'] && loc['@_start'] && loc['@_stop']);
    return {
        variation_id: archive['@_VariationID'],
        variation_name: archive['@_VariationName'],
        variation_type: archive['@_VariationType'],
        record_status: archive.RecordStatus,
        species: archive.Species?.['#text'] ?? archive.Species,
        gene_symbols: alleles.flatMap(allele => allele.GeneList?.Gene ?? []).map((gene) => gene['@_Symbol']).filter(Boolean),
        clinical_significances: [classification?.Description].filter(Boolean),
        review_statuses: [classification?.ReviewStatus].filter(Boolean),
        conditions: [...new Set(conditions)],
        chromosomal_locations: locations.map((loc) => (loc['@_Assembly'] ? loc['@_Assembly'] + ' ' : '') + 'chr' + loc['@_Chr'] + ':' + loc['@_start'] + '-' + loc['@_stop']),
        hgvs_expressions: alleles.flatMap(allele => allele.HGVSlist?.HGVS ?? [])
            .map((entry) => entry.NucleotideExpression?.Expression).filter(Boolean),
    };
}
async function searchVariants(args) {
    const query = args.query;
    if (!query)
        return err('query is required');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(query, retmax, retstart);
    return txt({
        query,
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
        unmatched_phrases: result.unmatched_phrases,
    });
}
async function getVariantSummary(args) {
    const ids = args.ids;
    const id = args.id;
    const idList = ids || (id ? [id] : null);
    if (!idList || idList.length === 0)
        return err('id or ids is required');
    if (idList.length > 50)
        return err('Maximum 50 IDs per request');
    const result = await esummary(idList);
    // Extract the uid list and variant records
    const uids = result.uids || [];
    const variants = uids.map((uid) => {
        const r = result[uid];
        return {
            uid,
            title: r?.title,
            variant_type: r?.obj_type,
            gene_sort: r?.gene_sort,
            clinical_significance: (r.germline_classification ?? r.clinical_significance)?.description,
            review_status: (r.germline_classification ?? r.clinical_significance)?.review_status,
            last_evaluated: (r.germline_classification ?? r.clinical_significance)?.last_evaluated,
            variation_set: r?.variation_set,
            supporting_submissions: r?.supporting_submissions,
            protein_change: r?.protein_change,
        };
    });
    return txt({
        total: variants.length,
        variants,
    });
}
async function searchByGene(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(`${gene}[gene]`, retmax, retstart);
    return txt({
        gene,
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
        unmatched_phrases: result.unmatched_phrases,
    });
}
async function searchByCondition(args) {
    const condition = args.condition;
    if (!condition)
        return err('condition is required');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(`${condition}[disease/phenotype]`, retmax, retstart);
    return txt({
        condition,
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
        unmatched_phrases: result.unmatched_phrases,
    });
}
async function searchBySignificance(args) {
    const significance = args.significance;
    if (!significance)
        return err('significance is required');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(`${significance}[clinical significance]`, retmax, retstart);
    return txt({
        significance,
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
        unmatched_phrases: result.unmatched_phrases,
    });
}
async function getVariantDetails(args) {
    const id = args.id;
    if (!id)
        return err('id is required');
    const xml = await efetch(id);
    const parsed = parseVariationXml(xml, id);
    return txt({
        id,
        ...parsed,
    });
}
async function combinedSearch(args) {
    const gene = args.gene;
    const condition = args.condition;
    const significance = args.significance;
    if (!gene && !condition && !significance)
        return err('At least one of gene, condition, or significance is required');
    const parts = [];
    if (gene)
        parts.push(`${gene}[gene]`);
    if (condition)
        parts.push(`${condition}[disease/phenotype]`);
    if (significance)
        parts.push(`${significance}[clinical significance]`);
    const query = parts.join(' AND ');
    const retmax = args.retmax || 20;
    const retstart = args.retstart || 0;
    const result = await esearch(query, retmax, retstart);
    return txt({
        query,
        filters: { gene, condition, significance },
        count: parseInt(result.count, 10),
        retmax: parseInt(result.retmax, 10),
        retstart: parseInt(result.retstart, 10),
        ids: result.idlist,
        unmatched_phrases: result.unmatched_phrases,
    });
}
async function getGeneVariantsSummary(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const limit = args.limit || 10;
    const retmax = Math.min(limit, 50);
    // Step 1: Search for variants by gene
    const searchResult = await esearch(`${gene}[gene]`, retmax);
    const ids = searchResult.idlist;
    if (ids.length === 0) {
        return txt({
            gene,
            unmatched_phrases: searchResult.unmatched_phrases,
            count: 0,
            message: `No ClinVar variants found for gene ${gene}`,
            variants: [],
        });
    }
    // Step 2: Get summaries for the found IDs
    const summaryResult = await esummary(ids);
    const uids = summaryResult.uids || [];
    const variants = uids.map((uid) => {
        const r = summaryResult[uid];
        return {
            uid,
            title: r?.title,
            variant_type: r?.obj_type,
            gene_sort: r?.gene_sort,
            clinical_significance: (r.germline_classification ?? r.clinical_significance)?.description,
            review_status: (r.germline_classification ?? r.clinical_significance)?.review_status,
            last_evaluated: (r.germline_classification ?? r.clinical_significance)?.last_evaluated,
            protein_change: r?.protein_change,
        };
    });
    return txt({
        gene,
        unmatched_phrases: searchResult.unmatched_phrases,
        total_count: parseInt(searchResult.count, 10),
        showing: variants.length,
        variants,
    });
}
// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------
const METHODS = [
    'search_variants',
    'get_variant_summary',
    'search_by_gene',
    'search_by_condition',
    'search_by_significance',
    'get_variant_details',
    'combined_search',
    'get_gene_variants_summary',
];
const server = new Server({ name: 'clinvar-server', version: '1.0.0' }, { capabilities: { tools: {} } });
const catalog = {
    tools: [
        {
            name: 'clinvar_data',
            description: 'Query ClinVar for variant interpretations, clinical significance, gene-disease associations, and submission data via NCBI E-utilities. Choose a method and supply its parameters.',
            inputSchema: {
                type: 'object',
                properties: {
                    method: {
                        type: 'string',
                        enum: METHODS,
                        description: [
                            'search_variants - Free-text search for ClinVar variants, returns IDs and count',
                            'get_variant_summary - Get summary data for one or more variant IDs',
                            'search_by_gene - Search variants associated with a gene symbol',
                            'search_by_condition - Search variants associated with a disease/phenotype',
                            'search_by_significance - Search variants by clinical significance (e.g. pathogenic, benign)',
                            'get_variant_details - Get detailed variant record including HGVS, genomic location, submissions',
                            'combined_search - Search with multiple filters: gene + condition + significance',
                            'get_gene_variants_summary - Two-step: search by gene then return variant summaries',
                        ].join('\n'),
                    },
                    query: {
                        type: 'string', pattern: '\\S',
                        description: 'Free-text search query for search_variants (e.g. "BRCA1 pathogenic", "NM_000059.4:c.68_69del").',
                    },
                    id: {
                        type: 'string', pattern: '\\S',
                        description: 'ClinVar variant ID for get_variant_summary or get_variant_details.',
                    },
                    ids: {
                        type: 'array',
                        items: { type: 'string', pattern: '\\S' },
                        minItems: 1, maxItems: 50,
                        description: 'Array of ClinVar variant IDs for get_variant_summary (max 50).',
                    },
                    gene: {
                        type: 'string', pattern: '\\S',
                        description: 'Gene symbol (e.g. BRCA1, TP53) for search_by_gene, combined_search, or get_gene_variants_summary.',
                    },
                    condition: {
                        type: 'string', pattern: '\\S',
                        description: 'Disease or phenotype name for search_by_condition or combined_search (e.g. "Breast cancer", "Lynch syndrome").',
                    },
                    significance: {
                        type: 'string', pattern: '\\S',
                        description: 'Clinical significance for search_by_significance or combined_search (e.g. "pathogenic", "likely benign", "uncertain significance").',
                    },
                    retmax: {
                        type: 'integer', minimum: 1, maximum: 500,
                        description: 'Maximum number of results to return from search (default: 20, max: 500).',
                    },
                    retstart: {
                        type: 'integer', minimum: 0,
                        description: 'Offset for pagination in search results (default: 0).',
                    },
                    limit: {
                        type: 'integer', minimum: 1, maximum: 50,
                        description: 'Max variants to retrieve summaries for in get_gene_variants_summary (default: 10, max: 50).',
                    },
                },
                required: ['method'],
                additionalProperties: false,
            },
        },
    ],
};
const validate = new AjvJsonSchemaValidator().getValidator(catalog.tools[0].inputSchema);
server.setRequestHandler(ListToolsRequestSchema, async () => catalog);
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== 'clinvar_data') {
        return err(`Unknown tool: ${request.params.name}`);
    }
    const args = (request.params.arguments ?? {});
    const check = validate(args);
    if (!check.valid)
        return err(check.errorMessage);
    const ids = [args.id, ...(args.ids ?? [])];
    if (ids.some(id => id !== undefined && !/^[1-9]\d*$/.test(String(id))))
        return err('Expected numeric ClinVar IDs');
    const method = args.method;
    try {
        switch (method) {
            case 'search_variants':
                return await searchVariants(args);
            case 'get_variant_summary':
                return await getVariantSummary(args);
            case 'search_by_gene':
                return await searchByGene(args);
            case 'search_by_condition':
                return await searchByCondition(args);
            case 'search_by_significance':
                return await searchBySignificance(args);
            case 'get_variant_details':
                return await getVariantDetails(args);
            case 'combined_search':
                return await combinedSearch(args);
            case 'get_gene_variants_summary':
                return await getGeneVariantsSummary(args);
            default:
                return err(`Unknown method: ${method}. Valid: ${METHODS.join(', ')}`);
        }
    }
    catch (e) {
        const axErr = e;
        if (axErr.response) {
            return err(`NCBI API ${axErr.response.status}: ${axErr.response.statusText}`);
        }
        return err(e instanceof Error ? e.message : String(e));
    }
});
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('ClinVar MCP Server running on stdio');
}
main().catch((e) => {
    console.error('Server error:', e);
    process.exit(1);
});
