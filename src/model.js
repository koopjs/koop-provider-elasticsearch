'use strict';
const proj4 = require('proj4');
const proj = proj4('GOOGLE', 'WGS84');
const HitConverter = require('./utils/hitConverter');
const GeoHashUtil = require('./utils/geohashUtil');
const IndexInfo = require('./utils/indexInfo');
const WhereParser = require('./utils/whereParser');
const distanceConstants = require('./utils/distanceConstants');
const Logger = require('@koopjs/logger');
const config = require('config');
const logger = new Logger(config);
const moment = require('moment');
const rewind = require('@mapbox/geojson-rewind');
const ElasticConnectUtil = require('./utils/elasticConnectUtil');
const OpensearchConnectUtil = require('./utils/opensearchConnectUtil');
const {GeoTileAggregation} = require('./subLayers/geoTileAggregation');
const {GeoHashAggregation} = require('./subLayers/geoHashAggregation');
const {GeoHexAggregation} = require('./subLayers/geoHexAggregation');
const {GeoLineAggregation} = require('./subLayers/geoLineAggregation');
const index = require("polygon-splitter");

module.exports = function (koop) {
    this.dataCache = {};
    this.customSymbolizers = [];
    this.customSubLayers = [new GeoTileAggregation(), new GeoHashAggregation(), new GeoHexAggregation(),
        new GeoLineAggregation()];
    this.customIndexNameBuilder = undefined;

    this.setTimeExtent = function (featureCollection) {
        featureCollection.metadata.timeInfo.timeExtent = [this.startFieldStats.min, this.endFieldStats.max];
    };

    this.getTileOffset = function (z, minimumOffset = 4.864) {
        // Emulate the offset that would come from a feature service request with a minimum of 4.864
        // Level 22 has 0.019 meters per pixel and this increases by a factor of 2 as the tile level goes down
        return Math.max(minimumOffset, 0.019 * Math.pow(2, 22 - parseInt(z)));
    }

    this.getData = async function (req, callback) {
        // let startMillis = Date.now().valueOf();
        if (!this.searchClients) {
            let esClients = ElasticConnectUtil.initializeESClients();
            let osClients = OpensearchConnectUtil.initializeOSClients();
            this.searchClients = {...esClients, ...osClients};
            this.esConfig = null;
            this.indexInfo = new IndexInfo(this.searchClients);
        }
        const esId = req.params.host;
        this.client = this.searchClients[esId].child();

        const serviceName = req.params.id;

        let layerId = req.params.layer;
        this.esConfig = config.esConnections[esId];
        if(!this.esConfig){
            this.esConfig = config.osConnections[esId];
        }
        const indexConfig = this.esConfig.indices[serviceName];

        let query = req.query;
        if (req.method === "POST") {    // for POST, take the query parameters from the body
            // look for malformed where
            if (req.body.where === "undefined") {
                delete req.body.where;
            }

            if (!query) {
                query = {};
            }
            query = { ...query, ...req.body};

            // extract int/boolean fields sent as application/x-www-form-urlencoded strings
            let { returnCountOnly, limit, resultOffset, resultRecordCount, inSR } = query;
            ({ returnCountOnly } = sanitizeBools({ returnCountOnly }));
            ({ limit, resultOffset, resultRecordCount, inSR } = sanitizeInts({ limit, resultOffset, resultRecordCount, inSR }));
            query = { ...query, returnCountOnly, limit, resultOffset, resultRecordCount };
        }

        let extent = indexConfig.extent;
        let customSymbolizer = this.getCustomSymbolizer(indexConfig);

        if (!extent) {
            // use global extent by default
            extent = {
                'xmin': -20037507.067161843,
                'ymin': -20037507.067161843,
                'xmax': 20037507.067161843,
                'ymax': 20037507.067161843,
                'spatialReference': {
                    'wkid': 102100
                }
            };
        }

        if (req.url.includes('VectorTileServer')) {
            layerId = indexConfig.vectorLayerID ? indexConfig.vectorLayerID.toString() : "0";
            query.inSR = 102100;
            if (req.params.x && req.params.y && req.params.z) {
                const tileBBox = getTileBBox(req, customSymbolizer);
                query.geometry = tileBBox;
                query.maxAllowableOffset = this.getTileOffset(req.params.z, indexConfig.vectorLayerMinimumOffset);
                //TODO: Investigate using the bbox extent (must be in web mercator)
                extent = undefined;
            }
        } else {
            extent = undefined;
            if (query.geometry) {
                query.geometry = normalizeGeometry(query.geometry, query.inSR);
            }
        }
        if (!indexConfig) {
            logger.warn("No Layer with name " + serviceName + " is configured.");
            callback(new Error("No Layer with name " + serviceName + " is configured."), "No Layer with name " + serviceName + " is configured.");
            return;
        }

        let featureCollection = {
            type: 'FeatureCollection',
            features: [],
            metadata: {
                name: serviceName,
                maxRecordCount: indexConfig.maxResults,
                extent: extent,
                supportsPagination: false
            },
            filtersApplied: {
                where: true,
                geometry: true
            }
        };

        if (indexConfig.capabilities) {
            featureCollection.metadata.capabilities = indexConfig.capabilities;
        }

        if (indexConfig.templates) {
            featureCollection.metadata.templates = indexConfig.templates;
        }

        if (customSymbolizer) {
            featureCollection.metadata.vt = customSymbolizer.vtStyle();
        } else if (indexConfig.vectorStyle) {
            featureCollection.metadata.vt = indexConfig.vectorStyle;
        }

        // For Time Aware Layers
        if (indexConfig.timeInfo) {
            featureCollection.metadata.timeInfo = indexConfig.timeInfo;
            // if time extent is not present in config, we'll need to generate it at some point.
            if ((indexConfig.timeInfo.timeExtent && indexConfig.timeInfo.timeExtent.length === 2) ||
                (this.startFieldStats !== undefined && this.endFieldStats !== undefined)) {
                if (this.startFieldStats !== undefined && this.endFieldStats !== undefined) {
                    this.setTimeExtent(featureCollection);
                }
            } else {
                // get the time extent from the index
                try {
                    let result = await this.indexInfo.getStatistics(esId, indexConfig.index, indexConfig.timeInfo.startTimeField);
                    this.startFieldStats = result;
                    if (indexConfig.timeInfo.startTimeField !== indexConfig.timeInfo.endTimeField) {
                        this.endFieldStats = await this.indexInfo.getStatistics(esId, indexConfig.index, indexConfig.timeInfo.endTimeField);
                        this.setTimeExtent(featureCollection);
                    } else {
                        this.endFieldStats = result;
                        this.setTimeExtent(featureCollection);
                    }
                } catch (e) {
                    callback(e, featureCollection);
                }
            }
        }

        if (indexConfig.idField) {
            featureCollection.metadata.idField = indexConfig.idField;
        }

        // validate bounds here
        if (query.geometry && !query.distance && !validateBounds(query.geometry)) {
            callback(null, featureCollection);
            return;
        }

        // logger.debug(JSON.stringify(query));
        if (layerId === "0" || undefined === layerId) {
            try {

                // Caching
                let cachingEnabled = indexConfig.caching?.enabled || false;
                let cacheTTL = indexConfig.caching?.seconds * 1000 || 0;

                try {
                    if (cachingEnabled && cacheTTL && this.dataCache[esId][serviceName]?.time >= Date.now().valueOf() - cacheTTL) {
                        logger.info(`${esId}/${serviceName} has a valid cache`);
                        featureCollection = this.dataCache[esId][serviceName].featureCollection;
                    }
                } catch (e) {
                    // ignore
                }

                if (featureCollection.features.length === 0) { // no cache
                    featureCollection = await this.setFeatureCollectionDynamically({esId, indexConfig, query, customSymbolizer, serviceName, featureCollection});
                }// end of cache not being set

                let returnObject = {layers: [featureCollection]};
                if (indexConfig.subLayers && indexConfig.subLayers.length && undefined === layerId) {
                    let mapping = await this.indexInfo.getMapping(esId, indexConfig.index, indexConfig.mapping);
                    const subLayers = buildDefaultSubLayers(indexConfig, mapping, this.customSubLayers, query);
                    returnObject.layers = returnObject.layers.concat(subLayers);
                    // logger.debug(`Total Time: ${(Date.now().valueOf() - startMillis)/1000} seconds`);
                    callback(null, returnObject);
                } else {
                    // logger.debug(`Total Time: ${(Date.now().valueOf() - startMillis)/1000} seconds`);
                    callback(null, featureCollection);
                }
            } catch (error) {
                logger.error(error);
                callback(error, featureCollection);
            }
            // Handle getMapping promise rejections so browser gets an error response instead of hanging


        } else if (indexConfig.subLayers && indexConfig.subLayers.length >= parseInt(layerId)) {
            const subLayerType = indexConfig.subLayers[parseInt(layerId) - 1];
            let customSubLayer = this.customSubLayers.find(sub => sub.name === subLayerType.name);

            if (customSubLayer) {
                this.indexInfo.getMapping(esId, indexConfig.index, indexConfig.mapping).then(mapping => {
                    let maxRecords = query.resultRecordCount;
                    let esQuery = buildESQuery(indexConfig, query, {
                        maxRecords,
                        mapping,
                        customIndexNameBuilder: this.customIndexNameBuilder
                    });
                    featureCollection = customSubLayer.getFeatures({
                        indexConfig, mapping, query: esQuery, esClient: this.client, featureCollection,
                        queryParameters: query
                    }).then(subLayerFeatureCollection => {
                        // logger.debug(`Total Time: ${(Date.now().valueOf() - startMillis)/1000} seconds`);
                        callback(null, subLayerFeatureCollection);
                    }).catch(error => {
                        callback(error, featureCollection);
                    });
                }).catch(error => {
                    // Handle getMapping promise rejections so browser gets an error response instead of hanging
                    logger.error(error);
                    callback(error, featureCollection);
                });

            }

        }
    }

    this.setFeatureCollectionDynamically = async function (options) {
        let {esId, indexConfig, query, customSymbolizer, serviceName, featureCollection} = options;
        let mapping = await this.indexInfo.getMapping(esId, indexConfig.index, indexConfig.mapping);
        featureCollection.metadata.fields = this.indexInfo.getFields(mapping, indexConfig.idField, indexConfig.returnFields, !!indexConfig.editor);
        if (indexConfig.mapFieldNames) {
            for (const mappedField in indexConfig.mapFieldNames) {
                const fieldMeta = featureCollection.metadata.fields.find((curMeta) => curMeta.name === mappedField);
                if (!fieldMeta) {
                    continue;
                }

                fieldMeta.name = indexConfig.mapFieldNames[mappedField];
                fieldMeta.alias = indexConfig.mapFieldNames[mappedField];
            }
        }
        let maxRecords = query.resultRecordCount;
        if (!maxRecords || maxRecords > indexConfig.maxResults) {
            maxRecords = indexConfig.maxResults;
        }

        if (query?.returnCountOnly === true) {
            let countQuery = buildESQuery(indexConfig, query, {
                mapping,
                customIndexNameBuilder: this.customIndexNameBuilder
            });
            try {
                const resp = await this.client.count(countQuery);
                logger.debug("count resp:", resp);
                featureCollection.count = resp.body.count;
            } catch (err) {
                logger.error(err.message);
            }
            return featureCollection;
        }

        let esQuery = buildESQuery(indexConfig, query, {
            maxRecords,
            mapping,
            customIndexNameBuilder: this.customIndexNameBuilder,
            isCacheQuery: indexConfig.caching?.enabled || false
        });

        if(!query.geometry && (!query.where || query.where === "1=1") && indexConfig.maxLayerInfoResults){
            esQuery.body.size = indexConfig.maxLayerInfoResults;
        }

        // check for join shapes
        let useJoinShapes = !!indexConfig.shapeIndex;
        let joinShapeHits = null;
        let hitConverter = new HitConverter(customSymbolizer);

        if (useJoinShapes) {
            let joinConfig = this.esConfig.shapeIndices[indexConfig.shapeIndex.name];
            joinShapeHits = await queryJoinShapes(indexConfig.shapeIndex.name, null, joinConfig, this.client, query);
            hitConverter.setJoinShapes(joinShapeHits, joinConfig);

            let joinValues = joinShapeHits.map(hit => {
                let joinPath = joinConfig.joinField.split('.');
                let joinVal = hit._source[joinPath[0]];
                for (let i = 1; i < joinPath.length; i++) {
                    if (joinPath[i] !== 'keyword') { // keyword is a property of a field and not a field itself
                        joinVal = joinVal[joinPath[i]];
                    }
                }
                return joinVal;
            });

            // update the query with the valid join values
            esQuery = updateQueryWithJoinValues(esQuery, joinValues, indexConfig);
        }
        // logger.debug(esQuery);
        // logger.debug(`Build ES Query In: ${(Date.now().valueOf() - startMillis)/1000} seconds`);
        let startESQueryMillis = Date.now().valueOf();
        // console.log(JSON.stringify(esQuery, null, 2));
        let searchResponse = await this.client.search(esQuery);
        searchResponse = searchResponse.body;
        // let startParseMillis = Date.now().valueOf();
        let totalHits = isNaN(searchResponse.hits.total) ? searchResponse.hits.total.value : searchResponse.hits.total;
        logger.debug("Returned " + searchResponse.hits.hits.length + " Features out of a total of " + totalHits);

        for (let i = 0; i < searchResponse.hits.hits.length; i++) {
            try {
                let feature = hitConverter.featureFromHit(searchResponse.hits.hits[i], indexConfig,
                    {
                        mapping: mapping,
                        maxAllowableOffset: query.maxAllowableOffset
                    });
                if (feature) {
                    featureCollection.features.push(feature);
                }
            } catch (e) {
                logger.warn(`Failed to parse ${JSON.stringify(searchResponse.hits.hits[i])} with following error:`);
                logger.error(e);
            }

        }
        // logger.debug(`Parsed Features ${featureCollection.features.length} In: ${(Date.now().valueOf() - startParseMillis)/1000} seconds`);
        // logger.debug(`Total parsed features: ${featureCollection.features.length}`);
        //logger.debug("Counts were from query: " + JSON.stringify(esQuery.body.query));

        // if an result offset is specified use it, otherwise the offset is 0
        let offset = query.resultOffset;
        if (!offset) {
            offset = 0;
        }

        // Set the returned features limit flags
        if ((totalHits - offset) > maxRecords) {
            logger.verbose(`(totalHits - offset) > maxRecords: ${(totalHits - offset) > maxRecords}`);

            // Below both of these flags need to be set. Setting limitExceeded means the limit we determined
            // was exceeded, and filtersApplied.limit tells featureserver plugin that we are limiting the features
            // so that it will take into account the limitExceeded flag we set in metadata.
            featureCollection.metadata.limitExceeded = true;
            featureCollection.filtersApplied = {
                limit: true
            };
        }

        // This does not appear to fix the "requested provider has no "idField" assignment. This can cause errors in ArcGIS clients" error.
        //featureCollection.metadata.idField = "OBJECTID";


        // featureCollection.filtersApplied.projection = true;

        if (indexConfig.geometryType === "geo_point" && indexConfig.allowMultiPoint === true) {
            featureCollection.metadata.geometryType = "MultiPoint";
        } else if (featureCollection.features.length && featureCollection.features[0].geometry !== undefined) {
            featureCollection.metadata.geometryType = featureCollection.features[0].geometry.type;
        } else {
            featureCollection.metadata.geometryType = indexConfig.geometryType;
        }

        // returnCountOnly only set. This appears to trigger the count response in featureserver
        if (!featureCollection.count) {
            featureCollection.count = searchResponse.hits.hits.length;
        }

        // if there is an offset
        if (offset > 0) {
            featureCollection.filtersApplied.offset = true;
        }

        if (indexConfig.reversePolygons) {
            featureCollection = rewind(featureCollection);
        }

        // Cache the feature collection if in use
        if (indexConfig.caching?.enabled) {
            featureCollection.filtersApplied.geometry = false;
            featureCollection.filtersApplied.where = false;
            if (!this.dataCache[esId]) {
                this.dataCache[esId] = {}
            }
            this.dataCache[esId][serviceName] = {
                featureCollection,
                time: Date.now().valueOf()
            };
        }

        return featureCollection;
    }

    function sanitizeBools(args) {
        for (let arg in args) {
            if (typeof args[arg] === 'string') {
                args[arg] = (args[arg] === 'true');
            }
        }

        return args;
    }

    function sanitizeInts(args) {
        for (let arg in args) {
            if (typeof args[arg] === 'string') {
                const val = Number.parseInt(args[arg]);
                if (!Number.isNaN(val)) {
                    args[arg] = val;
                }
            }
        }

        return args;
    }

    this.registerCustomIndexNameBuilder = function (indexer) {
        this.customIndexNameBuilder = indexer;
    }

    this.registerCustomSymbolizer = function (symbolizer) {
        this.customSymbolizers.push(symbolizer);
    }

    this.registerCustomSubLayer = function (subLayer) {
        this.customSubLayers.push(subLayer);
    }

    this.getCustomSymbolizer = function (indexConfig = {}) {
        return this.customSymbolizers.find(symbolizer => {
            return symbolizer.name === indexConfig.customSymbolizer
        });
    }

    function tile2long(x, z) {
        return (x / Math.pow(2, z) * 360 - 180);
    }

    function tile2lat(y, z) {
        const n = Math.PI - 2 * Math.PI * y / Math.pow(2, z);
        return (180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))));
    }

    function getTileBBox(request, customSymbolizer) {
        let x = parseInt(request.params.x);
        let y = parseInt(request.params.y);
        let z = parseInt(request.params.z);
        let buffer = customSymbolizer ? customSymbolizer.tileBuffer : 0;
        let xmin = tile2long(x, z);
        let xmax = tile2long(x + 1, z);
        let ymin = tile2lat(y + 1, z);
        let ymax = tile2lat(y, z);
        let ydiff = ymax - ymin;
        let xdiff = xmax - xmin;
        xmin = xmin - Math.abs(xdiff * buffer);
        ymin = ymin - Math.abs(ydiff * buffer);
        xmax = xmax + Math.abs(xdiff * buffer);
        ymax = ymax + Math.abs(ydiff * buffer);
        return {xmin, ymin, xmax, ymax};
    }

    async function queryJoinShapes(joinIndexName, joinValues, joinConfig, esClient, requestQuery) {
        let queryBody = {
            index: joinIndexName,
            body: {
                query: {
                    bool: {
                        must: []
                    }
                }
            },
            size: 1000
        };
        if (joinConfig.maxResults) {
            queryBody.size = joinConfig.maxResults;
        }
        if (joinValues) {
            let valueTerms = {terms: {}};
            valueTerms.terms[joinConfig.joinField] = joinValues;
            queryBody.body.query.bool.must.push(valueTerms);
        }

        let geoFilter = buildGeoFilter(requestQuery, joinConfig);
        if (geoFilter) {
            queryBody.body.query.bool.filter = [];
            queryBody.body.query.bool.filter.push(geoFilter);
        }

        try {
            logger.debug(JSON.stringify(queryBody, null, 2));
            let response = await esClient.search(queryBody);
            let shapeHits = response.body.hits.hits;
            return Promise.resolve(shapeHits);
        } catch (e) {
            return Promise.reject(e);
        }
    }

    function updateQueryWithJoinValues(queryBody, joinValues, indexConfig) {
        let valueTerms = {terms: {}};
        valueTerms.terms[indexConfig.shapeIndex.joinField] = joinValues;
        queryBody.body.query.bool.must.push(valueTerms);
        return queryBody;
    }

    function buildESQuery(indexConfig, query, options) {
        let maxRecords = (typeof options.maxRecords === 'string') ? parseInt(options.maxRecords) : options.maxRecords;
        let mapping = options.mapping;
        let customIndexNameBuilder = options.customIndexNameBuilder;
        let isCacheQuery = options.isCacheQuery || false;
        let rawSearchKey = 'rawElasticQuery';
        let indexName = indexConfig.index;
        if (indexConfig.hasOwnProperty("indexNameConfig")) {
            if (customIndexNameBuilder) {
                indexName = customIndexNameBuilder(indexConfig, query);
            }
        }
        let esQuery = {
            index: indexName,
            ignore_unavailable: true,
            body: {
                query: {
                    bool: {
                        must: []
                    }
                }
            }
        };

        // add collapse
        if (indexConfig.collapse) {
            esQuery.body.collapse = indexConfig.collapse;
        }

        // add sorting
        if (query.orderByFields) {  // use sort order given in query
            const orderByFields = query.orderByFields.split(',');
            const sort = [];
            for (let field of orderByFields) {
                let sortOrder = "asc";
                if (field.includes(" DESC")) {
                    sortOrder = "desc";
                    field = field.split(" DESC")[0];
                } else if (field.includes(" ASC")) {
                    field = field.split(" ASC")[0];
                }

                // if we weren't configured with an idField, we generated one called OBJECTID
                // from the _id value, so don't try to sort by OBJECTID
                if (!indexConfig.idField && (field === "OBJECTID")) {
                    continue;
                }

                if (indexConfig.mapFieldNames) {
                    field = reverseMapFieldNames([field], indexConfig.mapFieldNames)[0];
                }

                let fieldParts = field.split('.');
                let fieldMapping = mapping;
                fieldParts.forEach(part => fieldMapping = fieldMapping?.[part]?.properties ? fieldMapping[part].properties : fieldMapping[part]);
                if (!fieldMapping) {
                    continue;   // don't sort by unmapped fields
                } else if (fieldMapping.type === "text") {
                    if (fieldMapping.fields?.keyword?.type === "keyword") {
                        field = `${field}.keyword`;
                    } else {
                        continue;   // don't sort by text fields
                    }
                }

                sort.push({ [field]: sortOrder });
            }
            if (sort.length) {
                esQuery.body.sort = sort;
            }
        } else if (indexConfig.sort) {  // fallback to sort order from config
            esQuery.body.sort = indexConfig.sort;
        }

        if (indexConfig.geometryField && !indexConfig.isTable) {
            esQuery.body.query.bool.must.push({exists: {field: indexConfig.geometryField}});
        }

        // Only set size attribute if maxRecords was passed in.
        if (maxRecords) {
            esQuery.body.size = maxRecords;
        }

        // when caching, keep anything other than a configured query out of the ES query.
        if (!isCacheQuery) {
            // time aware data
            if (query.time && indexConfig.timeInfo) {
                let timeVals = query.time.split(',');
                if (timeVals.length === 2) {
                    let startTimeRange = {
                        range: {}
                    };
                    startTimeRange.range[indexConfig.timeInfo.startTimeField] = {
                        gte: timeVals[0]
                    };

                    let endTimeRange = {
                        range: {}
                    };
                    endTimeRange.range[indexConfig.timeInfo.endTimeField] = {
                        lte: timeVals[1]
                    };

                    esQuery.body.query.bool.must.push(startTimeRange);
                    esQuery.body.query.bool.must.push(endTimeRange);
                }
            }

            if (query.objectIds) {
                if (indexConfig.idField) {
                    if (!isNaN(query.objectIds)) {
                        query.objectIds = [query.objectIds];
                    } else if (!Array.isArray(query.objectIds)) {
                        query.objectIds = query.objectIds.split(',').map(oid => oid.trim()).filter(x => !!x);
                    }
                    // terms query
                    let idTerms = {terms: {}};
                    idTerms.terms[indexConfig.idField] = query.objectIds;
                    esQuery.body.query.bool.must.push(idTerms);
                } else {
                    // actual document ids
                    let idsQuery = {
                        ids: {values: query.objectIds}
                    };
                    esQuery.body.query.bool.must.push(idsQuery);
                }
            }

            if (query.where && query.where.indexOf(rawSearchKey) > -1) {
                logger.debug("Original Where Clause: \n" + query.where);
                //get a substring after the search key, then get everything to the right of the first equal sign and left
                //of the next &.  This should be the raw elastic query object
                var elasticQueryString = query.where.slice(query.where.indexOf(rawSearchKey)).split(' AND')[0];
                var elasticQueryVal = elasticQueryString.split('=')[1];
                if (elasticQueryVal[elasticQueryVal.length - 1] === ')') {
                    elasticQueryVal = elasticQueryVal.slice(0, elasticQueryVal.length - 1);
                }
                logger.debug("Extracted Raw Elastic Query: \n" + elasticQueryVal);
                esQuery.body.query = Object.assign(esQuery.body.query, JSON.parse(elasticQueryVal));

                //remove this part of the where clause
                query.where = query.where.replace('(' + elasticQueryString + ' AND ', '');
                query.where = query.where.replace(elasticQueryString, '');

                //check for redundant parens
                if (query.where[0] === '(') {
                    query.where = query.where.substring(1, query.where.length - 1);
                }
                logger.debug("Remaining where clause: \n" + query.where);
            }

            // set the elasticsearch 'from' to the resultOffset of the query to support pagination.
            if (query.resultOffset) {
                esQuery.body.from = query.resultOffset;
            }
        } // of caching not enabled

        let whereParser = new WhereParser();
        if (query.where || indexConfig.queryDefinition) {

            // server-side we can apply a query definition to simplify a layer's output via the queryDefinition index
            // config property. we append to any existing request where clause.
            let finalQuery;
            if (query.where && query.where !== "" && indexConfig.queryDefinition) {
                finalQuery = "(" + query.where + ") AND " + indexConfig.queryDefinition;
            } else if (indexConfig.queryDefinition) {
                finalQuery = indexConfig.queryDefinition;
            } else {
                finalQuery = query.where;
            }

            if (isCacheQuery) {
                if (indexConfig.queryDefinition) {
                    finalQuery = indexConfig.queryDefinition;
                } else {
                    finalQuery = "1=1";
                }
            }
            var boolClause = whereParser.parseWhereClause(finalQuery, indexConfig.dateFields, indexConfig.returnFields, indexConfig.mapReturnValues, mapping, indexConfig.mapFieldNames);
            if (boolClause) {
                if (boolClause.bool) {
                    if (indexConfig.geometryField && !indexConfig.isTable) {
                        if (boolClause.bool.must) {
                            boolClause.bool.must.push({exists: {field: indexConfig.geometryField}});
                        } else {
                            boolClause.bool.must = [
                                {exists: {field: indexConfig.geometryField}}
                            ];
                        }
                    }
                    esQuery.body.query = boolClause;
                } else {
                    esQuery.body.query.bool.must.push(boolClause);
                }
            }

        }

        if (query.geometry && indexConfig.geometryField && !isCacheQuery) { // don't bother if no geometry from the original index or we're doing caching

            let geoFilter = buildGeoFilter(query, indexConfig);
            if (geoFilter) {
                if (!esQuery.body.query.bool.filter) {
                    esQuery.body.query.bool.filter = [];
                }
                esQuery.body.query.bool.filter.push(geoFilter);
            }
        }

        if (query.sourceSearch && indexConfig.sourceSearchFields) {
            // custom parameter was passed in asking us to look for a term in all fields
            var sourceSearchTerms = query.sourceSearch.split(',');
            esQuery.body.query.bool.should = [];
            for (var i = 0; i < sourceSearchTerms.length; i++) {
                esQuery.body.query.bool.should.push(
                    {
                        multi_match: {
                            query: sourceSearchTerms[i],
                            type: "phrase_prefix",
                            fields: indexConfig.sourceSearchFields
                        }
                    }
                );
            }
            esQuery.body.query.bool.minimum_should_match = 1;
        }

        // If it isn't a return count only request, then we can specify
        // which columns to return using the ArcGIS outFields parameter
        if (query.returnCountOnly !== true || isCacheQuery) {

            // handle outFields so that only the requested fields are returned
            if (query.outFields && query.outFields !== "*") {
                var outFieldsArray = query.outFields.split(',');
                esQuery._source = reverseMapFieldNames(outFieldsArray, indexConfig.mapFieldNames);
            } else {
                // if outfields wasn't specified, then return all the fields per the index config
                if (!esQuery._source) {
                    esQuery._source = reverseMapFieldNames(indexConfig.returnFields, indexConfig.mapFieldNames);
                }
            }

            if (indexConfig.geometryField && ((query.returnGeometry !== false) || (indexConfig.geometryField && indexConfig.isTable))) {
                esQuery._source.push(indexConfig.geometryField);
            }
        }

        // logger.debug(`Outbound Network call, Elastic query to index: ${esQuery.index}: Query:`);
        // logger.debug(esQuery.body);
        return esQuery;
    }

    function reverseMapFieldNames(fields, mapFieldNames = {}) {
        const mappings = Object.entries(mapFieldNames);
        const ret = [];
        for (const field of fields) {
            const mapping = mappings.find(([mapFrom, mapTo]) => mapTo === field);
            if (mapping) {
                ret.push(mapping[0]);
            } else {
                ret.push(field);
            }
        }
        return ret;
    }

    function buildGeoFilter(query, indexConfig) {
        let geoFilter;
        if (query.distance) {
            geoFilter = {
                geo_distance: {
                    distance: `${query.distance}${distanceConstants[query.units]}`
                }
            };
            geoFilter.geo_distance[indexConfig.geometryField] = [query.geometry.x, query.geometry.y];
        } else {
            let bbox = query.geometry;
            if (!bbox) {
                return null;
            }
            let topLeft = undefined;
            let bottomRight = undefined;

            if (bbox.rings !== undefined) {
                bbox.xmin = 180.0;
                bbox.xmax = -180.0;
                bbox.ymax = -90.0;
                bbox.ymin = 90.0;
                for (let ringIdx = 0; ringIdx < bbox.rings[0].length; ringIdx++) {
                    bbox.xmin = Math.min(bbox.xmin, bbox.rings[0][ringIdx][0]);
                    bbox.xmax = Math.max(bbox.xmax, bbox.rings[0][ringIdx][0]);
                    bbox.ymin = Math.min(bbox.ymin, bbox.rings[0][ringIdx][1]);
                    bbox.ymax = Math.max(bbox.ymax, bbox.rings[0][ringIdx][1]);
                }
            }

            topLeft = [bbox.xmin, bbox.ymax];
            bottomRight = [bbox.xmax, bbox.ymin];

            // check bounds
            topLeft[0] = Math.max(-180.0, topLeft[0]);
            bottomRight[0] = Math.min(180.0, bottomRight[0]);
            bottomRight[1] = Math.max(-90.0, bottomRight[1]);
            topLeft[1] = Math.min(90.0, topLeft[1]);


            if (indexConfig.geometryType === "geo_point") {
                geoFilter = {
                    geo_bounding_box: {}
                };

                geoFilter.geo_bounding_box[indexConfig.geometryField] = {
                    top_left: topLeft,
                    bottom_right: bottomRight
                };
            } else {
                geoFilter = {
                    geo_shape: {}
                };

                geoFilter.geo_shape[indexConfig.geometryField] = {
                    shape: {
                        type: "envelope",
                        coordinates: [topLeft, bottomRight]
                    },
                    relation: "intersects"
                };
            }
        }
        return geoFilter;
    }

    function buildDefaultSubLayers(indexConfig, mapping, customSubLayers, query) {

        let index = indexConfig.index;
        let subLayerNames = indexConfig.subLayers.map(agg => agg.name)
        let returnFields = indexConfig.returnFields;
        let subLayerList = [];

        subLayerNames.forEach(subName => {
            let customSubLayer = customSubLayers.find(customSub => customSub.name === subName);
            if (customSubLayer) {
                let subLayerConfig = indexConfig.subLayers.find(subConfig => subConfig.name === subName);
                let subLayerCollection = {
                    type: 'FeatureCollection',
                    features: [],
                    metadata: {
                        name: `${index}_${subName}`,
                        maxRecordCount: 6000
                    }
                };
                let defaultFeature = {
                    type: 'Feature',
                    geometry: {
                        "type": subLayerConfig.geometryType || "Polygon",
                        "coordinates": [
                            [[100.0, 0.0], [101.0, 0.0], [101.0, 1.0],
                                [100.0, 1.0], [100.0, 0.0]]
                        ]
                    },
                    properties: customSubLayer.defaultReturnFields(mapping, indexConfig, query.customAggregations)
                };
                if (defaultFeature.geometry.type === "Point") {
                    defaultFeature.geometry.coordinates = defaultFeature.geometry.coordinates[0][0];
                }
                subLayerCollection.features = [defaultFeature];

                subLayerList.push(subLayerCollection);
            }
        });
        return subLayerList;
    }

    function normalizeGeometry(geometry, inSR) {

        let spatialRef = inSR;
        if (typeof geometry === "string") {
            try {
                let jsonGeom = JSON.parse(geometry);
                geometry = jsonGeom;
            } catch (e) {
                logger.silly(`String passed as geometry that cannot be cast to JSON`);
            }
        }

        if (geometry.spatialReference && geometry.spatialReference.wkid) {
            spatialRef = geometry.spatialReference.wkid;
        }

        if (typeof spatialRef === "string") {
            spatialRef = parseInt(spatialRef);
        }


        if (geometry.xmin || typeof geometry === 'string') {
            // is a bounding box
            let topLeft = [geometry.xmin, geometry.ymax];
            let bottomRight = [geometry.xmax, geometry.ymin];

            if (typeof geometry === 'string') {
                // arcmap
                geometry = geometry.split(',');
                topLeft = [Number(geometry[0]), Number(geometry[3])];
                bottomRight = [Number(geometry[2]), Number(geometry[1])];
            }

            if (spatialRef === 102100) {
                topLeft = proj.forward([geometry.xmin, geometry.ymax]);
                bottomRight = proj.forward([geometry.xmax, geometry.ymin]);
            }

            return {
                xmin: topLeft[0],
                xmax: bottomRight[0],
                ymin: bottomRight[1],
                ymax: topLeft[1],
                spatialReference: {wkid: 4326}
            };
        } else {
            // actual geometry
            if (spatialRef === 102100) {
                // convert
                if (geometry.rings) {
                    geometry.rings = geometry.rings.map(ring => {
                        return ring.map(coord => {
                            return proj.forward(coord);
                        });
                    });
                } else if (geometry.x) {
                    // point
                    let reprojPoint = proj.forward([geometry.x, geometry.y]);
                    geometry.x = reprojPoint[0];
                    geometry.y = reprojPoint[1];
                }
            }

            geometry.spatialReference = {wkid: 4326};
            return geometry;
        }

    }

    function validateBounds(geometry) {
        // if geometry is a bounding box, check it, otherwise create a bounding box from the geometry
        // and then check that created bounding box.
        let bbox = geometry;
        if (bbox.ymax !== undefined) {
            if (bbox.xmax == null && bbox.xmin == null) {
                return false;
            }
        }

        if (bbox.rings !== undefined) {
            bbox.xmin = 180.0;
            bbox.xmax = -180.0;
            bbox.ymax = -90.0;
            bbox.ymin = 90.0;
            for (var ringIdx = 0; ringIdx < bbox.rings[0].length; ringIdx++) {
                bbox.xmin = Math.min(bbox.xmin, bbox.rings[0][ringIdx][0]);
                bbox.xmax = Math.max(bbox.xmax, bbox.rings[0][ringIdx][0]);
                bbox.ymin = Math.min(bbox.ymin, bbox.rings[0][ringIdx][1]);
                bbox.ymax = Math.max(bbox.ymax, bbox.rings[0][ringIdx][1]);
            }
        }

        let topLeft = [bbox.xmin, bbox.ymax];
        let bottomRight = [bbox.xmax, bbox.ymin];

        // check bounds
        topLeft[0] = Math.max(-180.0, topLeft[0]);
        bottomRight[0] = Math.min(180.0, bottomRight[0]);
        bottomRight[1] = Math.max(-90.0, bottomRight[1]);
        topLeft[1] = Math.min(90.0, topLeft[1]);

        if (topLeft[0] === bottomRight[0] ||
            topLeft[1] === bottomRight[1] ||
            topLeft[1] < bottomRight[1]
        ) {
            return false;
        } else {
            return true;
        }
        return true;
    }
};
