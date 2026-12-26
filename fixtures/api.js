import axios from 'axios';

axios.defaults.adapter = async config => {
  const { url, params } = config;
  if (url === '/esearch.fcgi' && /^(field|phrase)-(0|1)$/.test(params.term)) {
    const [kind, count] = params.term.split('-');
    const diagnostic = kind === 'field' ? 'fieldsnotfound' : 'phrasesnotfound';
    return { config, data: { esearchresult: {
      count, idlist: count === '1' ? ['10'] : [], errorlist: { [diagnostic]: ['unmatched'] },
    } } };
  }
  if (params.term === 'short') return { config, data: { esearchresult: { count: '3', idlist: [] } } };
  if (url === '/efetch.fcgi') {
    if (params.rettype !== 'vcv' || !params.is_variationid) throw new Error('Expected VCV');
    if (params.id === '11') return { config, data: '<ClinVarResult-Set><VariationArchive VariationID="11">' +
      '<ClassifiedRecord><Genotype><Haplotype><SimpleAllele><Location>' +
      '<SequenceLocation Assembly="GRCh38" Chr="1" start="100" stop="100"/>' +
      '</Location></SimpleAllele><SimpleAllele><GeneList><Gene Symbol="SECOND"/></GeneList>' +
      '</SimpleAllele></Haplotype></Genotype></ClassifiedRecord></VariationArchive></ClinVarResult-Set>' };
    return { data: '<ClinVarResult-Set><VariationArchive VariationID="9" VariationName="A &amp; B">' +
      '<RecordStatus>current</RecordStatus><ClassifiedRecord><SimpleAllele>' +
      '<GeneList><Gene Symbol="EXAMPLE"/></GeneList></SimpleAllele>' +
      '<ClinicalAssertionList><Description>ignore</Description></ClinicalAssertionList>' +
      '</ClassifiedRecord></VariationArchive></ClinVarResult-Set>', config };
  }
  if (url === '/esummary.fcgi') return { config, data: {
    result: { uids: ['9'], '9': { germline_classification: { description: 'example' } } },
  } };
  if (params.term === 'invalid') return { config, data: { error: 'Request rejected' } };
  return { config, data: { esearchresult: { idlist: [], count: '0', retstart: '0', retmax: '0' } } };
};
