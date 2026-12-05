from django.conf import settings
from django.db import models
from django.utils import timezone

class Garment(models.Model):
    batch_name = models.CharField(max_length=255, blank=True, null=True, default="Uncategorized")
    name = models.CharField(max_length=255)
    category = models.CharField(max_length=100, blank=True, null=True, default="Uncategorized")  # NEW
    color = models.CharField(max_length=100, blank=True, null=True)                              # NEW
    cost_price = models.DecimalField(max_digits=10, decimal_places=2)
    # Tax added on top of a base price: cost_price is then base + tax. Both empty when there is no tax.
    cost_base = models.DecimalField(max_digits=10, decimal_places=2, blank=True, null=True)
    cost_tax_percent = models.DecimalField(max_digits=5, decimal_places=2, blank=True, null=True)
    selling_price = models.DecimalField(max_digits=10, decimal_places=2)
    image = models.ImageField(upload_to='garments/', blank=True, null=True)
    # Whether this garment's batch has arrived (On-hand) or is still on its way (Pre-order).
    BATCH_STATUS_CHOICES = [
        ('On-hand', 'On-hand'),
        ('Pre-order', 'Pre-order'),
    ]
    batch_status = models.CharField(max_length=20, choices=BATCH_STATUS_CHOICES, default='On-hand')
    # Hidden batches are left out of the public customer catalogue.
    batch_hidden = models.BooleanField(default=False)
    # Archived items are put away: kept for history and reports, but not shown or sold.
    archived = models.BooleanField(default=False)
    archived_at = models.DateTimeField(blank=True, null=True)
    # Shown on the style's card. Every batch record of the style keeps the same text.
    description = models.TextField(blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True)

    # ... rest of the code remains exactly the same

    @property
    def profit_per_piece(self):
        return self.selling_price - self.cost_price

    @property
    def total_pieces(self):
        return sum(item.quantity for item in self.sizes.all())

    @property
    def total_potential_profit(self):
        return self.total_pieces * self.profit_per_piece

    def __str__(self):
        return self.name

class GarmentPhoto(models.Model):
    """Extra photos of a garment, shown after its main photo (`Garment.image`)."""
    garment = models.ForeignKey(Garment, related_name='photos', on_delete=models.CASCADE)
    image = models.ImageField(upload_to='garments/')
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['id']


class SizeStock(models.Model):
    SIZE_CHOICES = [
        ('S', 'Small'),
        ('M', 'Medium'),
        ('L', 'Large'),
        ('XL', 'Extra Large'),
    ]
    garment = models.ForeignKey(Garment, related_name='sizes', on_delete=models.CASCADE)
    size = models.CharField(max_length=5, choices=SIZE_CHOICES)
    quantity = models.PositiveIntegerField(default=0)

    class Meta:
        unique_together = ('garment', 'size')

PAYMENT_METHODS = [
    ('GCash', 'GCash'),
    ('Maya', 'Maya'),
    ('GoTyme', 'GoTyme'),
    ('Cash', 'Cash'),
    ('Installment', 'Installment'),
    ('Split Payment', 'Split Payment'),
]
SPLIT_PAYMENT = 'Split Payment'
# What a split can be made of.
SPLIT_METHODS = ['GCash', 'Maya', 'GoTyme', 'Cash']


class SaleLog(models.Model):
    garment_name = models.CharField(max_length=255)
    size = models.CharField(max_length=5)
    quantity_sold = models.PositiveIntegerField(default=1)
    profit_earned = models.DecimalField(max_digits=10, decimal_places=2)
    sold_at = models.DateField(default=timezone.now)
    STATUS_CHOICES = [
    ('Pending', 'Pending'),
    ('Shipped', 'Shipped'),
    ('Received', 'Received'),
]
    status = models.CharField(max_length=50, choices=STATUS_CHOICES, default='Pending')
    # Batch the sold garment came from, captured at sale time for accurate batch analytics
    batch_name = models.CharField(max_length=255, blank=True, null=True)
    # The garment (batch record) this sale was taken from, so returns go back to that batch.
    garment_id = models.IntegerField(blank=True, null=True)
    # Selling price x quantity at the time of sale, minus any discount (the amount the sale brought in).
    amount_sold = models.DecimalField(max_digits=10, decimal_places=2, blank=True, null=True)
    # Promo code / voucher discount taken off this sale record, and the code that was used.
    discount = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    promo_code = models.CharField(max_length=100, blank=True, default='')
    # Records written by one checkout share this id, so a multi-item sale is listed as one sale.
    sale_group = models.CharField(max_length=40, blank=True, default='', db_index=True)
    # When the sale was recorded. Empty on records made before times were saved.
    created_at = models.DateTimeField(default=timezone.now, blank=True, null=True, editable=False)
    # Blank on records made before this was tracked, until someone edits them.
    payment_method = models.CharField(max_length=20, choices=PAYMENT_METHODS, blank=True, default='')
    # For a Split Payment, its two payments: [{method, amount}]. A sale has the whole split on each record.
    payment_split = models.JSONField(blank=True, null=True, default=list)
    # The pop-up event the sale was made at; empty for a sale at the boutique.
    popup = models.ForeignKey('PopUpEvent', related_name='sales', on_delete=models.SET_NULL, blank=True, null=True)
    # The admin's optional note for the sale. A sale has the same note on each of its records.
    note = models.TextField(blank=True, default='')


class PopUpEvent(models.Model):
    """A pop-up market the boutique sells at, listed for customers while it is upcoming."""
    name = models.CharField(max_length=120)
    venue = models.CharField(max_length=255)
    date = models.DateField()
    # Last day of an event that runs several days; empty for a one-day event.
    end_date = models.DateField(blank=True, null=True)
    start_time = models.TimeField(blank=True, null=True)
    end_time = models.TimeField(blank=True, null=True)
    notes = models.TextField(blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return self.name

# Update the Expense model at the bottom of models.py:
class Expense(models.Model):
    title = models.CharField(max_length=255)
    amount = models.DecimalField(max_digits=10, decimal_places=2)
    date = models.DateField(default=timezone.now)
    # NEW: Saves line-by-line itemized breakdown as JSON array
    breakdown = models.JSONField(default=list, blank=True, null=True)
    # Batch this expense is attributed to, for batch-scoped analytics
    batch_name = models.CharField(max_length=255, blank=True, null=True)

    def __str__(self):
        return f"{self.title} - ₱{self.amount}"

class PreOrder(models.Model):
    customer_name = models.CharField(max_length=255)
    item_name = models.CharField(max_length=255)
    size = models.CharField(max_length=50)
    color = models.CharField(max_length=50)
    items = models.JSONField(default=list, blank=True, null=True)
    # NEW FIELDS:
    price = models.DecimalField(max_digits=10, decimal_places=2, default=0.00)
    down_payment = models.DecimalField(max_digits=10, decimal_places=2, default=0.00)
    # Promo code / voucher discount; price and balance are already after it.
    discount = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    promo_code = models.CharField(max_length=100, blank=True, default='')
    payment_method = models.CharField(max_length=20, choices=PAYMENT_METHODS, blank=True, default='')
    # For a Split Payment, its two payments: [{method, amount}]. A sale has the whole split on each record.
    payment_split = models.JSONField(blank=True, null=True, default=list)
    
    is_paid = models.BooleanField(default=False)
    balance = models.DecimalField(max_digits=10, decimal_places=2, default=0.00)
    order_date = models.DateField(auto_now_add=True)
    # When the order was recorded. Empty on orders made before times were saved.
    created_at = models.DateTimeField(default=timezone.now, blank=True, null=True, editable=False)
    STATUS_CHOICES = [
        ('Pending', 'Pending'),
        ('Shipped', 'Shipped'),
        ('Received', 'Received'),
    ]
    address = models.CharField(max_length=255, blank=True, null=True)
    recipient_name = models.CharField(max_length=255, blank=True, null=True) # <--- ADD THIS
    contact_number = models.CharField(max_length=50, blank=True, null=True)
    status = models.CharField(max_length=50, choices=STATUS_CHOICES, default='Pending') # <--- ADD THIS

    def __str__(self):
        return f"{self.customer_name} - {self.item_name}"


class OnlineOrder(models.Model):
    """An order a customer placed on the website. Its stock is held until an admin confirms it
    (it becomes a PreOrder), cancels it, or the hold expires."""
    STATUS_CHOICES = [
        ('Awaiting', 'Awaiting'),
        ('Confirmed', 'Confirmed'),
        ('Cancelled', 'Cancelled'),
        ('Expired', 'Expired'),
    ]
    code = models.CharField(max_length=20, unique=True)
    customer_name = models.CharField(max_length=255)
    contact_number = models.CharField(max_length=50)
    # [{item_name, color, category, size, quantity, amount, allocations: [{garment_id, batch_name, quantity}]}]
    items = models.JSONField(default=list)
    total = models.DecimalField(max_digits=10, decimal_places=2)
    # Discount an admin gave this order; total is already after it.
    discount = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    promo_code = models.CharField(max_length=100, blank=True, default='')
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='Awaiting', db_index=True)
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField(db_index=True)
    preorder_id = models.IntegerField(blank=True, null=True)

    def __str__(self):
        return f"{self.code} - {self.customer_name}"


class ActivityLog(models.Model):
    """What a staff account did: logged in, recorded, edited or deleted a sale, changed its status."""
    user = models.ForeignKey(settings.AUTH_USER_MODEL, related_name='activity', on_delete=models.SET_NULL, blank=True, null=True)
    username = models.CharField(max_length=150)
    action = models.CharField(max_length=30)
    summary = models.TextField()
    details = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        ordering = ['-created_at', '-id']
