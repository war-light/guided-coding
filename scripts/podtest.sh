#!/usr/bin/env bash
# Run pytest for a checkout that a Kubernetes pod can't see: pipe its files into the pod's /tmp and run there.
# usage: POD_DEPLOY=deploy/my-backend [POD_CONFIG=/path/in/pod/config.ini] podtest.sh <checkout dir> [pytest args...]
#   POD_DEPLOY  the workload to exec into (required)
#   POD_CONFIG  a file inside the pod to copy next to the checkout (e.g. an untracked config), optional
set -euo pipefail
deploy=${POD_DEPLOY:?set POD_DEPLOY, e.g. deploy/my-backend}
dir=$1; shift
dest=/tmp/gc-$(basename "$dir")
copy=${POD_CONFIG:+ && cp $POD_CONFIG $dest/}
tar -C "$dir" --exclude=.git --exclude=__pycache__ --exclude=.pytest_cache -cf - . |
  kubectl exec -i "$deploy" -- sh -c "rm -rf $dest && mkdir -p $dest && tar -xf - -C $dest$copy"
kubectl exec "$deploy" -- sh -c "cd $dest && python -m pytest -p no:cacheprovider $(printf '%q ' "$@")"
