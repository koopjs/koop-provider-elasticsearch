const appConfig = require('config');
const {Client} = require('@opensearch-project/opensearch');
const fs = require('fs');

function initializeOSClients() {
    let osClients = {};
    for(let osId in appConfig.osConnections){
        let opensearchInfo = appConfig.osConnections[osId];
        try {
            const connectConfig = opensearchInfo.connectConfig;

            // extract cert and key from filenames if provided
            if (connectConfig?.ssl?.cert) {
                connectConfig.ssl.cert = fs.readFileSync(connectConfig.ssl.cert);
            }
            if (connectConfig?.ssl?.key) {
                connectConfig.ssl.key = fs.readFileSync(connectConfig.ssl.key);
            }

            osClients[opensearchInfo.id] = new Client(connectConfig);
        } catch (e) {
            console.error(e);
        }
    }
    return osClients;
}

exports.initializeOSClients = initializeOSClients;
