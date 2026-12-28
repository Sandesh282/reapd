import os
from django.http import HttpResponse
from django.urls import path


def health(_request):
    return HttpResponse("ok", content_type="text/plain")


def index(_request):
    port = os.environ.get("PORT", "3000")
    return HttpResponse(
        f"<!doctype html><html><body><h1>reapd-fixture-django</h1><p>port={port}</p></body></html>",
        content_type="text/html",
    )


urlpatterns = [
    path("health", health),
    path("", index),
]
