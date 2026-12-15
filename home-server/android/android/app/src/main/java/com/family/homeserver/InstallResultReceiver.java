package com.family.homeserver;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.widget.Toast;

/**
 * Result callback for PackageInstaller session commits (in-app updates).
 * STATUS_PENDING_USER_ACTION carries the system confirmation UI intent
 * that must be started for the install to proceed. Receives nothing
 * sensitive; exported=false, only trust our own PendingIntents.
 */
public class InstallResultReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm != null) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(confirm);
            }
        } else if (status == PackageInstaller.STATUS_SUCCESS) {
            Toast.makeText(ctx, "home-server updated", Toast.LENGTH_LONG).show();
        } else {
            Toast.makeText(ctx, "Update failed: " + (msg == null ? status : msg), Toast.LENGTH_LONG).show();
        }
    }
}
