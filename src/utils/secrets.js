const keytar = require("keytar");

const SERVICE = "WhatsAppAPI";

async function getSecret(name) {
    return await keytar.getPassword(
        SERVICE,
        name
    );
}

module.exports = {
    getSecret
};