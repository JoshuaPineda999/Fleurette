from rest_framework.permissions import BasePermission


def is_owner(user):
    """The shop owner's account (a superuser) can use everything; any other account is a staff account."""
    return bool(user and user.is_authenticated and user.is_superuser)


class OwnerOrStaffAllowed(BasePermission):
    """Default for the API: the owner can use every view. A staff account can use only what a view
    lists in `staff_access`: view actions for viewsets (e.g. 'list'), HTTP methods for other views."""

    def has_permission(self, request, view):
        user = request.user
        if not (user and user.is_authenticated):
            return False
        if user.is_superuser:
            return True
        allowed = getattr(view, 'staff_access', ())
        action = getattr(view, 'action', None)
        return action in allowed if action else request.method in allowed


class OwnerOrStaff(BasePermission):
    """Any signed-in account, owner or staff (for the few views staff are meant to use)."""

    def has_permission(self, request, view):
        return bool(request.user and request.user.is_authenticated)


class OwnerOnly(BasePermission):
    def has_permission(self, request, view):
        return is_owner(request.user)
