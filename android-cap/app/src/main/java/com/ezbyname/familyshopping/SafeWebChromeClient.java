package com.ezbyname.familyshopping;

import android.net.Uri;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

/**
 * Capacitor keeps one pending permission answer. When a camera and a location request overlap, it answers
 * the wrong one twice and the app crashes. Here only one request is open at a time; a second one is refused,
 * and the web app shows its normal "no access" message.
 */
class SafeWebChromeClient extends BridgeWebChromeClient {

    private boolean asking = false;

    SafeWebChromeClient(Bridge bridge) {
        super(bridge);
    }

    @Override
    public void onPermissionRequest(PermissionRequest request) {
        if (asking) {
            request.deny();
            return;
        }
        asking = true;
        super.onPermissionRequest(new AnswerOnce(request));
    }

    @Override
    public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
        if (asking) {
            callback.invoke(origin, false, false);
            return;
        }
        asking = true;
        super.onGeolocationPermissionsShowPrompt(
            origin,
            (from, allow, retain) -> {
                asking = false;
                callback.invoke(from, allow, retain);
            }
        );
    }

    private class AnswerOnce extends PermissionRequest {

        private final PermissionRequest request;
        private boolean answered = false;

        AnswerOnce(PermissionRequest request) {
            this.request = request;
        }

        private boolean first() {
            asking = false;
            boolean isFirst = !answered;
            answered = true;
            return isFirst;
        }

        @Override
        public Uri getOrigin() {
            return request.getOrigin();
        }

        @Override
        public String[] getResources() {
            return request.getResources();
        }

        @Override
        public void grant(String[] resources) {
            if (first()) request.grant(resources);
        }

        @Override
        public void deny() {
            if (first()) request.deny();
        }
    }
}
