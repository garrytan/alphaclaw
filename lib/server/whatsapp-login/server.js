// Wires the WhatsApp QR login service to the live server: the gateway socket
// and the restart state.
const { OPENCLAW_DIR } = require("../constants");
const { getGatewayPort } = require("../gateway");
const { createGatewayClient } = require("../chat/gateway-client");
const { isValidChannelAccountId } = require("../agents/shared");
const { createWhatsAppLoginService, createGatewayRequester } = require("./index");

const createServerWhatsAppLogin = ({ fs, restartRequiredState }) => {
  let requester = null;
  const requestGateway = (method, params, timeoutMs) => {
    if (!requester) {
      const wsModule = require("ws");
      requester = createGatewayRequester({
        fs,
        openclawDir: OPENCLAW_DIR,
        getGatewayPort,
        createGatewayClient,
        WebSocketImpl: wsModule.WebSocket || wsModule,
      });
    }
    return requester.request(method, params, timeoutMs);
  };
  return createWhatsAppLoginService({
    requestGateway,
    getGatewayStatus: () => restartRequiredState.getSnapshot(),
    isValidAccountId: isValidChannelAccountId,
  });
};

module.exports = { createServerWhatsAppLogin };
